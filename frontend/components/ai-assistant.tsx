"use client"

import type React from "react"
import { useState, useRef, useEffect } from "react"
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
} from "lucide-react"
import { useSearchParams } from "next/navigation"
import { Markdown } from "@/components/markdown"
import type { RetrievalReportedReason } from "@/lib/retrieval"
import Image from "next/image"

import { AIRateLimit } from "@/components/ui/ai-rate-limit"
import { useGithubStars } from "@/hooks/useGithubStars"
import { Avatar } from "@/components/ui/avatar"

// Point these at your own CodeAtlas fork to show its star count in the assistant header.
const CODEATLAS_REPO_OWNER = process.env.NEXT_PUBLIC_CODEATLAS_REPO_OWNER || ""
const CODEATLAS_REPO_NAME = process.env.NEXT_PUBLIC_CODEATLAS_REPO_NAME || ""

/**
 * Turns of conversation sent with each question. The server trims again to its
 * own limit; sending fewer here keeps the request body small.
 */
const MAX_HISTORY_TURNS = 8

interface AiAssistantProps {
  username: string
  repo: string
}

interface Grounding {
  used: boolean
  chunks?: number
  reason?: RetrievalReportedReason
  cached?: boolean
}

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
function describeGrounding({ used, chunks, reason, cached }: Grounding): string {
  let source: string
  if (used) source = `Grounded in ${chunks ?? 0} retrieved excerpt${chunks === 1 ? "" : "s"}`
  else if (reason === "file_scoped") source = "Answered from the open file"
  else if (reason === "no_matches") source = "Whole-repository context · index not ready yet"
  else if (reason === "unavailable") source = "Whole-repository context · retrieval offline"
  else source = "Whole-repository context"
  return cached ? `${source} · cached answer` : source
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

export default function AiAssistant({ username, repo }: AiAssistantProps) {
  const searchParams = useSearchParams()
  const filePath = searchParams?.get("file") || null
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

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
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const { stars, loading: starsLoading, error: starsError } = useGithubStars(CODEATLAS_REPO_OWNER, CODEATLAS_REPO_NAME)

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [messages])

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
    const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    const userMessage: Message = { role: "user", content: userInput, timestamp }
    setMessages((prev) => [...prev, userMessage])
    setInput("")
    setIsLoading(true)
    try {
      const baseUrl =
        typeof window !== "undefined"
          ? window.location.origin
          : process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000"
      // Send the conversation so far so follow-up questions resolve their
      // referents. `messages` still holds the pre-send state here, which is
      // exactly the history the server should see alongside `query`.
      const history = messages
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
        throw new Error(data.error || "Failed to generate response")
      }

      // Placeholder message that fills in as chunks arrive.
      const startedAt = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      setMessages((prev) => [...prev, { role: "assistant", content: "", timestamp: startedAt }])
      setIsStreaming(true)

      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      let answer = ""
      let streamError: string | null = null

      const applyChunk = (text: string) => {
        answer += text
        setMessages((prev) => {
          const next = [...prev]
          next[next.length - 1] = { role: "assistant", content: answer, timestamp: startedAt }
          return next
        })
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
          else if (event.type === "error") streamError = event.error
          else if (event.type === "done") {
            if (event.rateLimit) {
              window.dispatchEvent(
                new CustomEvent("aiRateLimitUpdate", { detail: event.rateLimit })
              )
            }
            // Present only when the turn was persisted; absent for signed-out
            // visitors and deployments without a database.
            if (event.conversationId) setConversationId(event.conversationId)
            if (event.usage?.retrieval) {
              const grounding: Grounding = { ...event.usage.retrieval, cached: event.cached === true }
              setMessages((prev) => {
                const next = [...prev]
                next[next.length - 1] = { ...next[next.length - 1], grounding }
                return next
              })
            }
          }
        }
      }

      setIsStreaming(false)

      if (streamError) throw new Error(streamError)
      if (!answer.trim()) throw new Error("No response received.")
    } catch (error) {
      console.error("Error generating response:", error)
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: "Sorry, I encountered an error while processing your request. Please try again.",
          timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        },
      ])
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
      setMessages([
        greeting,
        ...body.data.messages.map((message: { role: Message["role"]; content: string; createdAt: string }) => ({
          role: message.role,
          content: message.content,
          timestamp: new Date(message.createdAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          }),
        })),
      ])
    } catch {
      // Leave the current chat untouched rather than half-replacing it.
    }
  }

  return (
    <div className="flex flex-col h-full min-h-0 bg-background border-l border-border">
      {/* Header */}
      <div className="px-6 py-4 border-b border-border flex items-center justify-between bg-background/50 backdrop-blur-sm z-10">
        <div className="flex items-center gap-3">
          <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-primary/15 via-primary/10 to-accent-3/15 flex items-center justify-center border border-primary/25 overflow-hidden">
            <Image src="/logo.svg" alt="CodeAtlas" width={20} height={20} className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-mono text-[11px] uppercase tracking-[0.16em] text-foreground">CodeAtlas</h2>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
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
        <div className="flex items-center gap-3">
          <AIRateLimit />
          <ConversationMenu
            username={username}
            repo={repo}
            activeId={conversationId}
            onSelect={handleSelectConversation}
            onNew={handleNewConversation}
          />
        </div>
      </div>

      {/* Messages Area */}
      <ScrollArea className="flex-1 min-h-0">
        <div className="flex flex-col gap-6 p-6">
          {messages.map((message, index) => (
            <div
              key={index}
              className={`flex gap-4 ${message.role === "user" ? "flex-row-reverse" : "flex-row"}`}
            >
              {/* Avatar */}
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

              {/* Message Bubble */}
              <div className={`flex flex-col max-w-[85%] min-w-0 ${message.role === "user" ? "items-end" : "items-start"}`}>
                <div className="flex items-center gap-2 mb-1 px-1">
                  <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                    {message.role === "assistant" ? "CodeAtlas" : "You"}
                  </span>
                  <span className="text-[10px] text-muted-foreground">
                    {message.timestamp || (mounted ? new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : "")}
                  </span>
                </div>

                <div
                  className={`rounded-2xl px-5 py-3 shadow-sm text-sm leading-relaxed min-w-0 w-full ${message.role === "user"
                    ? "bg-primary text-primary-foreground rounded-tr-sm"
                    : "bg-muted border border-border text-foreground rounded-tl-sm"
                    }`}
                >
                  <Markdown fileLinks={{ username, repo }}>{message.content}</Markdown>
                </div>
                {message.grounding && (
                  <span className="mt-1 px-1 font-mono text-[10px] text-muted-foreground">
                    {describeGrounding(message.grounding)}
                  </span>
                )}
              </div>
            </div>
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
                  </div>
                </div>
              </div>
            </div>
          )}
          <div ref={messagesEndRef} className="h-4" />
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
