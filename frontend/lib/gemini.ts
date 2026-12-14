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

export interface GenerationOptions {
  /** Defaults to the conversational setting. Analyses use a lower value. */
  temperature?: number;
  maxOutputTokens?: number;
}

interface Attempt {
  label: string;
  client: GoogleGenerativeAI;
  model: string;
}

/** Primary key, secondary key, then the fallback model — each once, in order. */
function attempts(): Attempt[] {
  const list: Attempt[] = [{ label: 'primary key', client: primaryGenAI, model: MODEL_NAME }];
  if (secondaryGenAI) list.push({ label: 'secondary key', client: secondaryGenAI, model: MODEL_NAME });
  if (FALLBACK_MODEL_NAME !== MODEL_NAME) {
    list.push({ label: `fallback model ${FALLBACK_MODEL_NAME}`, client: primaryGenAI, model: FALLBACK_MODEL_NAME });
  }
  return list;
}

/** Run `start` against each attempt until one succeeds; report every failure if none does. */
async function withFailover<T>(start: (attempt: Attempt) => Promise<T>): Promise<T> {
  const failures: string[] = [];
  for (const attempt of attempts()) {
    try {
      const result = await start(attempt);
      logger.info(`Generating with ${attempt.label}`, { prefix: 'Gemini' });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.warn(`${attempt.label} failed: ${message}`, { prefix: 'Gemini' });
      failures.push(`${attempt.label}: ${message}`);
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

/**
 * Stream content, failing over across keys and models.
 *
 * Failover only covers *starting* the stream. Once the first chunk has been
 * emitted the client has already rendered text, so silently restarting
 * elsewhere would duplicate or contradict what the user is reading — a
 * mid-stream failure is surfaced instead.
 */
export async function* streamWithFallback(
  prompt: string,
  options: GenerationOptions = {}
): AsyncGenerator<string> {
  const stream = await withFailover(async ({ client, model }) =>
    (await client.getGenerativeModel({ model }).generateContentStream(request(prompt, options))).stream
  );

  for await (const chunk of stream) {
    const text = chunk.text();
    if (text) yield text;
  }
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
  return withFailover(async ({ client, model }) =>
    (await client.getGenerativeModel({ model }).generateContent(request(prompt, options))).response.text()
  );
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
