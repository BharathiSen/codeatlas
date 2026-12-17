"use client"

import type React from "react"
import { memo, useState, useRef, useEffect, useLayoutEffect } from "react"
import { ConversationMenu } from "@/components/conversation-menu"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  SendHorizontal,
  User,
  FileQuestion,
  Code,
  Lightbulb,
  Package,
  ChevronRight,
} from "lucide-react"
import { useSearchParams } from "next/navigation"
import { CitationLink, Markdown } from "@/components/markdown"
import type { RetrievalReportedReason, RetrievalSource } from "@/lib/retrieval"
import type { AnsweredBy, Provider } from "@/lib/gemini"
import Image from "next/image"

import { useGithubStars } from "@/hooks/useGithubStars"
import { clockTime, describeRefusal } from "@/lib/quota-message"
import { Avatar } from "@/components/ui/avatar"

// Point these at your own CodeAtlas fork to show its star count in the assistant header.
const CODEATLAS_REPO_OWNER = process.env.NEXT_PUBLIC_CODEATLAS_REPO_OWNER || ""
const CODEATLAS_REPO_NAME = process.env.NEXT_PUBLIC_CODEATLAS_REPO_NAME || ""

/**
 * Turns of conversation sent with each question. The server trims again to its
 * own limit; sending fewer here keeps the request body small.
 */
const MAX_HISTORY_TURNS = 8

/** Messages kept in the browser per repository, so a reload does not wipe the chat. */
const MAX_SAVED_MESSAGES = 60

/** How close to the bottom (px) still counts as "following" a streaming answer. */
const FOLLOW_THRESHOLD_PX = 80

const storageKey = (username: string, repo: string) => `codeatlas:chat:${username}/${repo}`

interface AiAssistantProps {
  username: string
  repo: string
  /** Sign-in or account menu from the server page; see RepoLayout. */
  accountControl?: React.ReactNode
}

interface Grounding {
  used: boolean
  chunks?: number
  /** The excerpts themselves; absent on answers saved before they were sent. */
  sources?: RetrievalSource[]
  reason?: RetrievalReportedReason
  cached?: boolean
  answeredBy?: AnsweredBy
}

const PROVIDER_LABELS: Record<Provider, string> = { groq: "Groq", gemini: "Gemini" }

interface Message {
  role: "user" | "assistant"
  content: string
  timestamp?: string
  /** Where the answer's context came from, from `usage.retrieval` on the done event. */
  grounding?: Grounding
}

/**
 * One line of provenance under an answer. The API has reported this on every
 * response since D-44, but only logs read it — a visitor could not tell an answer
 * built from retrieved excerpts from one built from the whole repository.
 */
function describeGrounding({ used, chunks, reason, cached, answeredBy }: Grounding): string {
  let source: string
  if (used) source = `Grounded in ${chunks ?? 0} retrieved excerpt${chunks === 1 ? "" : "s"}`
  else if (reason === "file_scoped") source = "Answered from the open file"
  else if (reason === "no_matches") source = "Whole-repository context · index not ready yet"
  else if (reason === "unavailable") source = "Whole-repository context · retrieval offline"
  else source = "Whole-repository context"
  if (answeredBy) source += ` · ${PROVIDER_LABELS[answeredBy.provider]}`
  return cached ? `${source} · cached answer` : source
}

/**
 * The provenance line, which opens into the excerpts the answer was built from:
 * each one a link to those lines in the viewer. Retrieval is the core of the
 * product, and until now it was a number nobody could check.
 */
function GroundingNote({ grounding, username, repo }: { grounding: Grounding; username: string; repo: string }) {
  const label = describeGrounding(grounding)
  const sources = grounding.sources ?? []
  if (sources.length === 0) {
    return <span className="mt-1 px-1 font-mono text-[10px] text-muted-foreground">{label}</span>
  }
  return (
    <details className="group mt-1 w-full min-w-0 px-1 font-mono text-[10px] text-muted-foreground">
      <summary className="flex cursor-pointer select-none list-none items-center gap-1 hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-3 w-3 flex-none transition-transform group-open:rotate-90" aria-hidden="true" />
        {label}
      </summary>
      <ol className="mt-1.5 space-y-1 border-l border-border pl-3">
        {sources.map((source, i) => (
          <li key={`${source.path}:${source.startLine}`} className="flex min-w-0 items-baseline gap-2">
            <span className="flex-none text-faint">{i + 1}</span>
            <CitationLink
              href={`/${username}/${repo}?file=${encodeURIComponent(source.path)}&lines=${source.startLine}-${source.endLine}`}
              title={`Open ${source.path}, lines ${source.startLine}–${source.endLine}`}
              className="min-w-0 truncate text-primary"
            >
              {source.path}:{source.startLine}-{source.endLine}
            </CitationLink>
            {source.symbol && <span className="min-w-0 truncate text-faint">{source.symbol}</span>}
          </li>
        ))}
      </ol>
    </details>
  )
}

interface QuickPromptButtonProps {
  icon: React.ReactNode
  label: string
  onClick: () => void
}

const QuickPromptButton = ({ icon, label, onClick }: QuickPromptButtonProps) => (
  <Button
    variant="outline"
    size="sm"
    className="flex items-center gap-1.5 hover:text-primary text-xs whitespace-nowrap transition-all"
    onClick={onClick}
  >
    {icon}
    {label}
  </Button>
)

export default function AiAssistant({ username, repo, accountControl }: AiAssistantProps) {
  const searchParams = useSearchParams()
  const filePath = searchParams?.get("file") || null

  const greeting: Message = {
    role: "assistant",
    content: `Hi! I'm CodeAtlas, your repository intelligence assistant for [${username}](https://github.com/${username})/[${repo}](https://github.com/${username}/${repo}). Ask me anything about this codebase.`,
  }

  const [messages, setMessages] = useState<Message[]>([greeting])
  const [input, setInput] = useState("")
  /*
   * The saved conversation this chat is appending to, or null for one that has
   * not been saved yet. The server returns it after the first persisted turn —
   * it is never invented here, because the server re-checks ownership of it.
   */
  const [conversationId, setConversationId] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [isStreaming, setIsStreaming] = useState(false)
  /** True once the saved chat has been read back, so the empty initial state never overwrites it. */
  const [restored, setRestored] = useState(false)
  const contentRef = useRef<HTMLDivElement>(null)
  /** Whether the view follows new text: false once the visitor scrolls up to read. */
  const followRef = useRef(true)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const { stars, loading: starsLoading, error: starsError } = useGithubStars(CODEATLAS_REPO_OWNER, CODEATLAS_REPO_NAME)

  /*
   * Restore this repository's chat after a reload. Read in an effect, not the
   * initial state, so the server render and the first client render agree.
   * Signed-in conversations are also saved server-side; this covers everyone.
   */
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey(username, repo)) ?? "null")
      if (Array.isArray(saved?.messages) && saved.messages.length > 0) {
        setMessages([greeting, ...saved.messages])
        setConversationId(typeof saved.conversationId === "string" ? saved.conversationId : null)
      }
    } catch {
      // Unreadable or blocked storage: start fresh rather than fail.
    }
    setRestored(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per repository
  }, [username, repo])

  // Saved between answers, not on every streamed chunk.
  useEffect(() => {
    if (!restored || isLoading) return
    try {
      const turns = messages.slice(1).slice(-MAX_SAVED_MESSAGES)
      if (turns.length === 0) localStorage.removeItem(storageKey(username, repo))
      else localStorage.setItem(storageKey(username, repo), JSON.stringify({ conversationId, messages: turns }))
    } catch {
      // Storage full or disabled: the chat still works, it just won't survive a reload.
    }
  }, [restored, isLoading, messages, conversationId, username, repo])

  /*
   * Scroll the chat's own viewport. `scrollIntoView` also scrolls every
   * ancestor — including the `overflow-hidden` page shell — so each chunk of
   * a streamed answer nudged the whole layout. Smooth scrolling per chunk also
   * queued dozens of competing animations; jumping is steadier.
   */
  const viewport = () =>
    contentRef.current?.closest<HTMLElement>("[data-radix-scroll-area-viewport]") ?? null

  useEffect(() => {
    const element = viewport()
    if (!element) return
    const onScroll = () => {
      followRef.current =
        element.scrollHeight - element.scrollTop - element.clientHeight < FOLLOW_THRESHOLD_PX
    }
    element.addEventListener("scroll", onScroll, { passive: true })
    // Diagrams and highlighted code finish drawing after the text arrives;
    // keep following when that late content makes the list taller.
    const resize = new ResizeObserver(() => {
      if (followRef.current) element.scrollTop = element.scrollHeight
    })
    if (contentRef.current?.parentElement) resize.observe(contentRef.current.parentElement)
    return () => {
      element.removeEventListener("scroll", onScroll)
      resize.disconnect()
    }
  }, [])

  useLayoutEffect(() => {
    const element = viewport()
    if (element && followRef.current) element.scrollTop = element.scrollHeight
  }, [messages, isLoading])

  useEffect(() => {
    if (!isLoading) inputRef.current?.focus()
  }, [isLoading])



  useEffect(() => {
    if (starsError) console.error("Error fetching GitHub stars:", starsError)
  }, [starsError])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!input.trim() || isLoading) return
    await sendMessage()
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (!input.trim() || isLoading) return
      sendMessage()
    }
  }

  const sendMessage = async () => {
    const userInput = input
    const userMessage: Message = { role: "user", content: userInput, timestamp: clockTime() }
    followRef.current = true
    setMessages((prev) => [...prev, userMessage])
    setInput("")
    setIsLoading(true)
    // Declared out here so a failure can keep whatever had already streamed.
    let answer = ""
    try {
      const baseUrl =
        typeof window !== "undefined"
          ? window.location.origin
          : process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000"
      // Send the conversation so far so follow-up questions resolve their
      // referents. `messages` still holds the pre-send state here, which is
      // exactly the history the server should see alongside `query`.
      // The greeting, always first, is left out: it tells the model nothing, and
      // sent as history it made every first question look like a follow-up,
      // which the answer cache never serves.
      const history = messages
        .slice(1)
        .slice(-MAX_HISTORY_TURNS)
        .map(({ role, content }) => ({ role, content }))

      const response = await fetch(`${baseUrl}/api/gemini`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username,
          repo,
          query: input,
          filePath,
          fetchOnlyCurrentFile:
            input.includes("Explain file contents of") || input.includes("Explain this file"),
          history,
          stream: true,
          conversationId,
        }),
      })

      // A refusal (quota, budget, validation) still arrives as the JSON envelope,
      // so anything that is not a stream is handled the old way.
      const isStream = response.headers.get("content-type")?.includes("x-ndjson")

      if (!isStream) {
        const data = await response.json()
        throw new Error(describeRefusal(data))
      }

      // Placeholder message that fills in as chunks arrive.
      const startedAt = clockTime()
      setMessages((prev) => [...prev, { role: "assistant", content: "", timestamp: startedAt }])
      setIsStreaming(true)

      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      let streamError: string | null = null

      /*
       * Chunks arrive faster than the screen redraws. Rendering each one
       * re-parsed the markdown dozens of times a second; one render per frame
       * shows the same text without the stutter.
       */
      let frame = 0
      const flush = () => {
        frame = 0
        setMessages((prev) => {
          const next = [...prev]
          next[next.length - 1] = { ...next[next.length - 1], content: answer }
          return next
        })
      }
      const applyChunk = (text: string) => {
        answer += text
        if (!frame) frame = requestAnimationFrame(flush)
      }

      // NDJSON: one JSON event per line, so split on newlines and keep the remainder.
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split("\n")
        buffer = lines.pop() ?? ""

        for (const line of lines) {
          if (!line.trim()) continue
          let event: any
          try {
            event = JSON.parse(line)
          } catch {
            continue // partial or malformed line; the next read completes it
          }

          if (event.type === "chunk") applyChunk(event.text)
          // The model dropped mid-answer and the server is writing it again.
          else if (event.type === "reset") answer = ""
          else if (event.type === "error") streamError = event.error
          else if (event.type === "done") {
            // Present only when the turn was persisted; absent for signed-out
            // visitors and deployments without a database.
            if (event.conversationId) setConversationId(event.conversationId)
            if (event.usage?.retrieval) {
              const grounding: Grounding = {
                ...event.usage.retrieval,
                cached: event.cached === true,
                answeredBy: event.usage.answeredBy,
              }
              setMessages((prev) => {
                const next = [...prev]
                next[next.length - 1] = { ...next[next.length - 1], grounding }
                return next
              })
            }
          }
        }
      }

      if (frame) cancelAnimationFrame(frame)
      flush()
      setIsStreaming(false)

      if (streamError) throw new Error(streamError)
      if (!answer.trim()) throw new Error("No answer came back. Please try again.")
    } catch (error) {
      console.error("Error generating response:", error)
      // A dropped connection surfaces as a bare TypeError; say what it means.
      const reason =
        error instanceof TypeError
          ? "Couldn't reach CodeAtlas. Check your connection and try again."
          : error instanceof Error
            ? error.message
            : "The answer could not be generated. Please try again."
      setMessages((prev) => {
        // Keep a partly streamed answer and say why it stopped, rather than
        // leaving it cut off with an unrelated error bubble underneath.
        const last = prev[prev.length - 1]
        if (answer.trim() && last?.role === "assistant") {
          return [...prev.slice(0, -1), { ...last, content: `${answer}\n\n---\n\n*Answer interrupted: ${reason}*` }]
        }
        if (last?.role === "assistant" && !last.content) prev = prev.slice(0, -1)
        return [...prev, { role: "assistant", content: reason, timestamp: clockTime() }]
      })
    } finally {
      setIsLoading(false)
      setIsStreaming(false)
    }
  }

  const handleQuickPrompt = (prompt: string) => setInput(prompt)

  /** Start over. The previous conversation stays saved and reachable. */
  const handleNewConversation = () => {
    setConversationId(null)
    setMessages([greeting])
    setInput("")
  }

  /** Reopen a saved conversation, replacing what is on screen. */
  const handleSelectConversation = async (id: string) => {
    try {
      const res = await fetch(`/api/conversations/${id}`)
      const body = await res.json()
      if (!body.success) return

      setConversationId(body.data.id)
      followRef.current = true
      setMessages([
        greeting,
        ...body.data.messages.map((message: { role: Message["role"]; content: string; createdAt: string }) => ({
          role: message.role,
          content: message.content,
          timestamp: clockTime(new Date(message.createdAt)),
        })),
      ])
    } catch {
      // Leave the current chat untouched rather than half-replacing it.
    }
  }

  return (
    <div className="flex flex-col h-full min-h-0 bg-background border-l border-border">
      {/* Header */}
      {/* From lg to xl the chat pane is only ~300px wide, so the status line folds away there and spacing tightens.
          The pane can be dragged narrower still, so the controls wrap under the title rather than over it. */}
      <div className="px-4 xl:px-6 py-4 border-b border-border flex flex-wrap items-center justify-between gap-2 bg-background/50 backdrop-blur-sm z-10">
        <div className="flex min-w-0 items-center gap-3">
          <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-primary/15 via-primary/10 to-accent-3/15 flex items-center justify-center border border-primary/25 overflow-hidden">
            <Image src="/logo.svg" alt="CodeAtlas" width={20} height={20} className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-mono text-[11px] uppercase tracking-[0.16em] text-foreground">CodeAtlas</h2>
            <div className="flex lg:hidden xl:flex items-center gap-2 text-xs text-muted-foreground">
              <span className="flex items-center gap-1">
                <span className="relative flex h-2 w-2">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-primary opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-primary"></span>
                </span>
                Online
              </span>
              {!starsLoading && !starsError && stars !== null && (
                <>
                  <span>•</span>
                  <a
                    href={`https://github.com/${CODEATLAS_REPO_OWNER}/${CODEATLAS_REPO_NAME}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1 hover:text-primary transition-colors"
                  >
                    <span className="text-primary">★</span>
                    {stars}
                  </a>
                </>
              )}
            </div>
          </div>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2 xl:gap-3">
          <ConversationMenu
            username={username}
            repo={repo}
            activeId={conversationId}
            onSelect={handleSelectConversation}
            onNew={handleNewConversation}
          />
          {accountControl}
        </div>
      </div>

      {/* Messages Area */}
      {/* Radix wraps the content in a `display: table` div, which grows to the widest
          code line and pushes every message past the edge of the pane. */}
      <ScrollArea className="flex-1 min-h-0 [&_[data-radix-scroll-area-viewport]>div]:!block">
        <div className="flex flex-col gap-6 p-6">
          {messages.map((message, index) => (
            <ChatMessage key={index} message={message} username={username} repo={repo} />
          ))}

          {isLoading && !isStreaming && (
            <div className="flex gap-4">
              <Avatar className="h-8 w-8 border border-border shadow-sm">
                <div className="h-full w-full bg-muted flex items-center justify-center overflow-hidden">
                  <Image src="/logo.svg" alt="CodeAtlas AI" width={20} height={20} className="w-5 h-5" />
                </div>
              </Avatar>
              <div className="flex flex-col items-start">
                <div className="flex items-center gap-2 mb-1 px-1">
                  <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">CodeAtlas</span>
                </div>
                <div className="bg-muted border border-border rounded-2xl rounded-tl-sm px-5 py-4 shadow-sm">
                  <div className="flex items-center gap-1.5">
                    <div className="h-2 w-2 bg-primary/50 rounded-full animate-bounce" style={{ animationDelay: "0ms" }} />
                    <div className="h-2 w-2 bg-primary/50 rounded-full animate-bounce" style={{ animationDelay: "150ms" }} />
                    <div className="h-2 w-2 bg-primary/50 rounded-full animate-bounce" style={{ animationDelay: "300ms" }} />
                    <WaitingStatus />
                  </div>
                </div>
              </div>
            </div>
          )}
          <div ref={contentRef} className="h-4" />
        </div>
      </ScrollArea>

      {/* Input Area */}
      <div className="p-4 border-t border-border bg-background">
        <div className="max-w-4xl mx-auto space-y-4">
          <div className="flex gap-2 overflow-x-auto pb-2 scrollbar-hide mask-linear-fade">
            <QuickPromptButton
              icon={<FileQuestion className="h-3.5 w-3.5" />}
              label={filePath ? "Explain this file" : "Explain structure"}
              onClick={() =>
                handleQuickPrompt(
                  filePath
                    ? `Explain file contents of : ${filePath}`
                    : "Explain the project structure And what it does?"
                )
              }
            />
            <QuickPromptButton
              icon={<Package className="h-3.5 w-3.5" />}
              label="Dependencies"
              onClick={() => handleQuickPrompt("What are the main dependencies of this project?")}
            />
            <QuickPromptButton
              icon={<Lightbulb className="h-3.5 w-3.5" />}
              label="Improvements"
              onClick={() => handleQuickPrompt("How can I improve this codebase?")}
            />
            <QuickPromptButton
              icon={<FileQuestion className="h-3.5 w-3.5" />}
              label="Create README.md"
              onClick={() => handleQuickPrompt("Create a README.md for this repository")}
            />
            <QuickPromptButton
              icon={<Code className="h-3.5 w-3.5" />}
              label="Generate tests"
              onClick={() => handleQuickPrompt("Generate a test for this code")}
            />
          </div>

          <form onSubmit={handleSubmit} className="relative group">
            <div className="absolute -inset-0.5 bg-gradient-to-r from-primary/20 via-accent-2/20 to-accent-3/20 rounded-xl blur opacity-0 group-hover:opacity-100 transition duration-500"></div>
            <div className="relative flex gap-2 bg-muted p-2 rounded-xl border border-border shadow-lg focus-within:border-primary focus-within:ring-1 focus-within:ring-primary/20 transition-all">
              <Textarea
                placeholder="Ask about this repository..."
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                className="flex-1 min-h-[44px] max-h-[200px] resize-none bg-transparent border-none focus-visible:ring-0 text-sm text-foreground placeholder:text-muted-foreground py-2.5 px-3"
                rows={1}
                disabled={isLoading}
                ref={inputRef}
              />
              <Button
                type="submit"
                size="icon"
                disabled={isLoading || !input.trim()}
                className={`h-[44px] w-[44px] rounded-lg transition-all duration-200 ${input.trim()
                  ? "bg-primary hover:bg-primary/90 text-primary-foreground shadow-lg shadow-primary/20"
                  : "bg-muted text-muted-foreground hover:bg-muted/80"
                  }`}
              >
                <SendHorizontal className="h-5 w-5" />
              </Button>
            </div>
          </form>
          <div className="text-center">
            <p className="text-[10px] text-muted-foreground">
              AI can make mistakes. Review generated code before use.
            </p>
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * One message. Memoised so a streaming answer re-renders only itself: earlier
 * messages keep their object identity across updates, so their markdown,
 * highlighted code and diagrams are not rebuilt on every chunk.
 */
/*
 * What the wait is for, until the first words arrive. Retrieval and prompt
 * assembly finish before the stream opens, so there is no stage to report from
 * the server; the copy is by elapsed time and claims no more than is true. It
 * keeps its own one-second clock so the rest of the chat does not re-render.
 */
function WaitingStatus() {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setSeconds((s) => s + 1), 1000)
    return () => clearInterval(timer)
  }, [])

  const text =
    seconds < 6
      ? "Finding the relevant code…"
      : seconds < 15
        ? "Reading it and drafting the answer…"
        : "Still working — busy periods can take up to half a minute…"
  return (
    <span className="ml-2 text-xs text-muted-foreground" aria-live="polite">
      {text}
    </span>
  )
}

const ChatMessage = memo(function ChatMessage({
  message,
  username,
  repo,
}: {
  message: Message
  username: string
  repo: string
}) {
  return (
    <div className={`flex gap-4 ${message.role === "user" ? "flex-row-reverse" : "flex-row"}`}>
      <Avatar className="h-8 w-8 border border-border shadow-sm shrink-0">
        {message.role === "assistant" ? (
          <div className="h-full w-full bg-muted flex items-center justify-center overflow-hidden">
            <Image src="/logo.svg" alt="CodeAtlas AI" width={20} height={20} className="w-5 h-5" />
          </div>
        ) : (
          <div className="h-full w-full bg-muted flex items-center justify-center">
            <User className="h-4 w-4 text-blue-400" />
          </div>
        )}
      </Avatar>

      <div className={`flex flex-col max-w-[85%] min-w-0 ${message.role === "user" ? "items-end" : "items-start"}`}>
        <div className="flex items-center gap-2 mb-1 px-1">
          <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
            {message.role === "assistant" ? "CodeAtlas" : "You"}
          </span>
          {message.timestamp && (
            <span className="text-[10px] text-muted-foreground">{message.timestamp}</span>
          )}
        </div>

        <div
          className={`rounded-2xl px-5 py-3 shadow-sm text-sm leading-relaxed min-w-0 w-full ${message.role === "user"
            ? "bg-primary text-primary-foreground rounded-tr-sm"
            : "bg-muted border border-border text-foreground rounded-tl-sm"
            }`}
        >
          {/* The first block's own top margin would add to the bubble's padding. */}
          <Markdown fileLinks={{ username, repo }} className="[&>:first-child]:mt-0">{message.content}</Markdown>
        </div>
        {message.grounding && <GroundingNote grounding={message.grounding} username={username} repo={repo} />}
      </div>
    </div>
  )
})
