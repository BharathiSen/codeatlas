import { GoogleGenerativeAI } from '@google/generative-ai';
import { ErrorCode } from '@/lib/api-response';
import { logger } from '@/lib/logger';

// Primary and secondary Gemini API clients
const primaryGenAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');
const secondaryGenAI = process.env.GEMINI_API_KEY_SECONDARY
  ? new GoogleGenerativeAI(process.env.GEMINI_API_KEY_SECONDARY)
  : null;

/*
 * Rolling alias by default rather than a pinned version.
 *
 * A pinned model (`gemini-2.5-flash-lite`) was retired mid-flight and returned
 * 404 "no longer available to new users", which took the assistant down
 * completely — both keys failed identically, so failover bought nothing. The
 * `-latest` alias tracks the current generation of the same tier. Pin it via
 * GEMINI_MODEL when reproducibility matters more than availability. See D-17.
 */
export const MODEL_NAME = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';

/*
 * Tried after both keys fail on the main model. The keys share a project's
 * capacity, so when Google reports the model overloaded (503 "high demand") the
 * secondary key fails identically; a different model is the failover that helps.
 */
export const FALLBACK_MODEL_NAME = process.env.GEMINI_FALLBACK_MODEL || 'gemini-flash-latest';

/*
 * Groq is tried first: measured on the same ~6,000-token question it wrote its
 * first text in 0.4-0.8 s and finished in ~2.5 s, against 2-10 s and 4-27 s for
 * Gemini (D-68). Its free tier is small, so a refusal is fast and Gemini takes
 * over; Gemini also runs on other hardware, so the two cover each other's
 * outages. Off unless GROQ_API_KEY is set, and read per request.
 */
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
/**
 * Prompt plus answer must fit the free tier's tokens-per-minute limit (8,000 for
 * gpt-oss-120b in December 2026), or the request is refused outright.
 */
const GROQ_MAX_REQUEST_TOKENS = Number(process.env.GROQ_MAX_REQUEST_TOKENS ?? 8_000);
/** Below this much room for the answer, Groq is not worth a request. */
const GROQ_MIN_ANSWER_TOKENS = 1_024;

export type Provider = 'groq' | 'gemini';

/** Which provider and model produced an answer. */
export interface AnsweredBy {
  provider: Provider;
  model: string;
}

export interface GenerationOptions {
  /** Defaults to the conversational setting. Analyses use a lower value. */
  temperature?: number;
  maxOutputTokens?: number;
  /** Pause before the second round of attempts. */
  retryDelayMs?: number;
  /** How long a stream may take to produce its first text before it counts as failed. */
  firstTextTimeoutMs?: number;
  /** How long a stream that has started writing may go silent before it counts as failed. */
  stallTimeoutMs?: number;
  /** After this long, a streamed answer starts no new attempts. */
  deadlineMs?: number;
  /** Told which attempt answered; again if a mid-answer failure is regenerated elsewhere. */
  onAnswer?: (answeredBy: AnsweredBy) => void;
}

/**
 * Yielded by `streamWithFallback` when generation has started again from the
 * beginning: whatever text came before it is to be discarded.
 */
export const RESTART = Symbol('restart');

/** True when the model refused its own output. Deterministic enough that retrying is pointless. */
export function isContentBlock(message: string): boolean {
  return /RECITATION|SAFETY|blocked/i.test(message);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error';
}

/** One provider, key and model: everything failover needs to try it. */
interface Attempt {
  label: string;
  provider: Provider;
  model: string;
  /** The answer's text as it arrives. Stops the request when `signal` aborts. */
  stream(prompt: string, options: GenerationOptions, signal: AbortSignal): AsyncIterable<string>;
  generate(prompt: string, options: GenerationOptions): Promise<string>;
}

function geminiAttempt(label: string, client: GoogleGenerativeAI, model: string): Attempt {
  return {
    label,
    provider: 'gemini',
    model,
    async *stream(prompt, options, signal) {
      const opening = client
        .getGenerativeModel({ model })
        .generateContentStream(request(prompt, options), { signal });
      // The SDK also rejects `response` when the stream fails. The failure is
      // handled through `stream`; left alone, this one is an unhandled rejection.
      opening.then(({ response }) => response.catch(() => {}), () => {});
      for await (const chunk of (await opening).stream) yield chunk.text();
    },
    async generate(prompt, options) {
      return (await client.getGenerativeModel({ model }).generateContent(request(prompt, options))).response.text();
    },
  };
}

/** The request body, or an error when the prompt leaves too little room under Groq's limit. */
function groqRequest(prompt: string, options: GenerationOptions, stream: boolean) {
  // Code tokenises denser than prose, so this errs high; four characters a token would let requests through to be refused.
  const promptTokens = Math.ceil(prompt.length / 3.5);
  const room = GROQ_MAX_REQUEST_TOKENS - promptTokens;
  if (room < GROQ_MIN_ANSWER_TOKENS) {
    throw new Error(`Prompt of ~${promptTokens} tokens is too large for Groq's ${GROQ_MAX_REQUEST_TOKENS}-token limit`);
  }
  return JSON.stringify({
    model: GROQ_MODEL,
    messages: [{ role: 'user', content: prompt }],
    temperature: options.temperature ?? 0.8,
    max_completion_tokens: Math.min(options.maxOutputTokens ?? 2048, room),
    // gpt-oss always reasons first: kept short, and out of the answer.
    reasoning_effort: 'low',
    include_reasoning: false,
    stream,
  });
}

async function groqFetch(key: string, body: string, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(GROQ_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body,
    signal,
  });
  if (!response.ok) throw new Error(`Groq ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response;
}

function groqAttempt(key: string): Attempt {
  return {
    label: `Groq ${GROQ_MODEL}`,
    provider: 'groq',
    model: GROQ_MODEL,
    async *stream(prompt, options, signal) {
      const response = await groqFetch(key, groqRequest(prompt, options, true), signal);
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffered = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        buffered += value;
        const lines = buffered.split('\n');
        buffered = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') return;
          const event = JSON.parse(data);
          if (event.error) throw new Error(`Groq: ${event.error.message ?? 'stream error'}`);
          const text = event.choices?.[0]?.delta?.content;
          if (text) yield text;
        }
      }
    },
    async generate(prompt, options) {
      const response = await groqFetch(key, groqRequest(prompt, options, false));
      const text = (await response.json()).choices?.[0]?.message?.content;
      if (!text) throw new Error('Groq returned no text');
      return text;
    },
  };
}

/** Groq, then Gemini's primary key, secondary key and fallback model — each once, in order. */
function attempts(): Attempt[] {
  const list: Attempt[] = [];
  if (process.env.GROQ_API_KEY) list.push(groqAttempt(process.env.GROQ_API_KEY));
  list.push(geminiAttempt('primary key', primaryGenAI, MODEL_NAME));
  if (secondaryGenAI) list.push(geminiAttempt('secondary key', secondaryGenAI, MODEL_NAME));
  if (FALLBACK_MODEL_NAME !== MODEL_NAME) {
    list.push(geminiAttempt(`fallback model ${FALLBACK_MODEL_NAME}`, primaryGenAI, FALLBACK_MODEL_NAME));
  }
  return list;
}

/**
 * Run `start` against each attempt until one succeeds, then, after a short
 * pause, against each once more: an overloaded model is often free again a
 * second later. No attempt starts after `deadline`. Reports every failure if
 * none succeeds.
 */
async function withFailover<T>(
  start: (attempt: Attempt) => Promise<T>,
  { retryDelayMs = 1_500, onAnswer }: GenerationOptions,
  deadline = Infinity
): Promise<T> {
  const failures: string[] = [];
  for (let round = 0; round < 2; round++) {
    if (round > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    for (const attempt of attempts()) {
      if (Date.now() >= deadline) break;
      try {
        const result = await start(attempt);
        logger.info(`Generating with ${attempt.label}`, { prefix: 'Gemini' });
        onAnswer?.({ provider: attempt.provider, model: attempt.model });
        return result;
      } catch (error) {
        const message = messageOf(error);
        if (isContentBlock(message)) throw error;
        logger.warn(`${attempt.label} failed: ${message}`, { prefix: 'Gemini' });
        failures.push(`${attempt.label}: ${message}`);
      }
    }
  }
  throw new Error(`Every attempt failed. ${failures.join(' | ')}`);
}

function request(prompt: string, options: GenerationOptions) {
  return {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: options.temperature ?? 0.8,
      maxOutputTokens: options.maxOutputTokens ?? 2048,
    },
  };
}

/** `work`, or a rejection if it has not settled within `ms`. */
async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No text from the model for ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One attempt's text.
 *
 * A model that stops sending without closing the connection raises no error on
 * its own, so silence is timed and turned into one. The clock runs only while
 * waiting on the model, and allows longer for the first text than between texts.
 */
async function* textStream(
  attempt: Attempt,
  prompt: string,
  options: GenerationOptions
): AsyncGenerator<string> {
  const { firstTextTimeoutMs = 30_000, stallTimeoutMs = 15_000 } = options;
  const abort = new AbortController();
  try {
    const chunks = attempt.stream(prompt, options, abort.signal)[Symbol.asyncIterator]();
    let patience = firstTextTimeoutMs;
    while (true) {
      const next = await within(chunks.next(), patience);
      if (next.done) return;
      const text = next.value;
      if (text) {
        patience = stallTimeoutMs;
        yield text;
      }
    }
  } finally {
    // Also cancels the request behind an attempt that was given up on.
    abort.abort();
  }
}

/**
 * Stream content, failing over across keys and models.
 *
 * Until the first text arrives nothing has been shown, so any attempt may be
 * replaced by the next. A stream that dies after that is regenerated with the
 * same set of attempts. A replacement can die part-way too, so it is collected
 * in full before anything is yielded: `RESTART`, then the whole new answer. If
 * none completes, the caller keeps the partial answer it already has.
 */
export async function* streamWithFallback(
  prompt: string,
  options: GenerationOptions = {}
): AsyncGenerator<string | typeof RESTART> {
  // Leaves room to finish inside the route's `maxDuration`.
  const deadline = Date.now() + (options.deadlineMs ?? 200_000);
  const { first, rest } = await withFailover(async (attempt) => {
    const rest = textStream(attempt, prompt, options);
    return { first: await rest.next(), rest };
  }, options, deadline);

  if (first.done) return;
  yield first.value;

  try {
    yield* rest;
    return;
  } catch (error) {
    const message = messageOf(error);
    if (isContentBlock(message)) throw error;
    logger.warn(`Stream failed mid-answer, regenerating: ${message}`, { prefix: 'Gemini' });
  }

  const replacement = await withFailover(async (attempt) => {
    const texts: string[] = [];
    for await (const text of textStream(attempt, prompt, options)) texts.push(text);
    if (texts.length === 0) throw new Error('The model returned no text');
    return texts;
  }, options, deadline);

  yield RESTART;
  yield* replacement;
}

/**
 * Generate content, failing over across keys and models.
 *
 * Shared by the assistant and the insights endpoint so both inherit the same
 * failover behaviour and model selection.
 */
export async function generateWithFallback(
  prompt: string,
  options: GenerationOptions = {}
): Promise<string> {
  return withFailover((attempt) => attempt.generate(prompt, options), options);
}

export interface GenerationFailure {
  code: typeof ErrorCode.UPSTREAM_RATE_LIMITED | typeof ErrorCode.UPSTREAM_ERROR | typeof ErrorCode.GENERATION_FAILED;
  /** Shown to the visitor, so it says what happened and what to do — never the provider's raw text. */
  error: string;
  status: number;
}

/**
 * Turn a provider error into something a visitor can act on.
 *
 * The raw message ("[GoogleGenerativeAI Error]: Error fetching from https://…
 * [503 ] This model is currently experiencing high demand…") reached the page
 * verbatim, and a stopped stream showed only "Sorry, I encountered an error".
 * The full message still goes to the log.
 */
export function describeGenerationFailure(message: string): GenerationFailure {
  if (/quota|rate limit|429|RESOURCE_EXHAUSTED/i.test(message)) {
    return {
      code: ErrorCode.UPSTREAM_RATE_LIMITED,
      error: 'The AI provider is rate-limiting requests right now. Please try again in a minute.',
      status: 503,
    };
  }
  if (/503|overloaded|high demand|UNAVAILABLE/i.test(message)) {
    return {
      code: ErrorCode.UPSTREAM_ERROR,
      error: 'The AI model is overloaded right now. Please try again in a minute.',
      status: 503,
    };
  }
  if (/RECITATION/.test(message)) {
    return {
      code: ErrorCode.GENERATION_FAILED,
      error:
        "The model stopped because the answer would have copied the repository's text word for word. " +
        'Ask for a summary or explanation instead of a copy.',
      status: 500,
    };
  }
  if (/SAFETY|blocked/i.test(message)) {
    return {
      code: ErrorCode.GENERATION_FAILED,
      error: "The model's safety filter stopped this answer. Try rephrasing the question.",
      status: 500,
    };
  }
  return {
    code: ErrorCode.GENERATION_FAILED,
    error: 'The answer could not be generated. Please try again.',
    status: 500,
  };
}
