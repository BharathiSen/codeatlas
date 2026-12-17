"use client"

import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import { Suspense, useState, useSyncExternalStore } from "react"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { FolderTree, Home, MessageSquare, Sparkles } from "lucide-react"
import FileExplorer from "@/components/file-explorer"
import AiAssistant from "@/components/ai-assistant"
import FileViewer from "@/components/file-viewer"
import RepoAnalyzer from "@/components/repo-analyzer"
import InsightsPanel from "@/components/insights-panel"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

interface RepoLayoutProps {
    repoData: any
    username: string
    repo: string
    /**
     * Sign-in or account menu, rendered by the server page and shown in the chat
     * header: the workspace has no site navbar, so without it a visitor who ran
     * out of requests had to leave the repository to sign in.
     */
    accountControl?: React.ReactNode
}

type CentreMode = "files" | "insights"
/** Which single pane is visible below `lg`, where three columns cannot fit. */
type MobilePane = "explorer" | "centre" | "assistant"

const MOBILE_PANES: { id: MobilePane; label: string; icon: typeof FolderTree }[] = [
    { id: "explorer", label: "Files", icon: FolderTree },
    { id: "centre", label: "Viewer", icon: Sparkles },
    { id: "assistant", label: "Chat", icon: MessageSquare },
]

function ViewerSkeleton() {
    return (
        <div className="space-y-2 p-4" aria-busy="true">
            <Skeleton className="h-5 w-1/3 bg-muted" />
            {Array.from({ length: 8 }).map((_, i) => (
                <Skeleton key={i} className="h-4 bg-muted" style={{ width: `${95 - i * 7}%` }} />
            ))}
        </div>
    )
}

/** Tailwind's `lg`: the width from which the three resizable panes are shown. */
const DESKTOP_QUERY = "(min-width: 1024px)"

function subscribeToWidth(onChange: () => void) {
    const query = window.matchMedia(DESKTOP_QUERY)
    query.addEventListener("change", onChange)
    return () => query.removeEventListener("change", onChange)
}

/**
 * Whether the desktop layout applies. The server cannot know, so it renders the
 * desktop layout and a phone switches right after hydration; the CSS classes on
 * each layout keep a phone from showing the desktop one meanwhile.
 */
function useIsDesktop(): boolean {
    return useSyncExternalStore(subscribeToWidth, () => window.matchMedia(DESKTOP_QUERY).matches, () => true)
}

export default function RepoLayout({ repoData, username, repo, accountControl }: RepoLayoutProps) {
    const searchParams = useSearchParams()
    const isDesktop = useIsDesktop()
    const [isLeftCollapsed, setIsLeftCollapsed] = useState(false)
    const [centreMode, setCentreMode] = useState<CentreMode>("files")
    /*
     * On a phone only one pane shows, and the viewer with no file open is an
     * empty screen. Open on the chat — the product — unless the link names a
     * file (a shared citation), which the viewer should show straight away.
     */
    const [mobilePane, setMobilePane] = useState<MobilePane>(
        searchParams?.get("file") ? "centre" : "assistant"
    )

    const explorer = (
        <Suspense fallback={<ViewerSkeleton />}>
            <FileExplorer repoData={repoData} />
        </Suspense>
    )

    const centre = (
        <div className="flex h-full min-h-0 flex-col">
            <div role="tablist" aria-label="Centre pane" className="flex flex-none gap-1 border-b border-border px-3 py-2">
                {(["files", "insights"] as const).map((mode) => (
                    <button
                        key={mode}
                        type="button"
                        role="tab"
                        aria-selected={centreMode === mode}
                        onClick={() => setCentreMode(mode)}
                        className={cn(
                            "rounded-md px-3 py-1.5 font-mono text-[11px] uppercase tracking-[0.1em] transition-colors",
                            centreMode === mode
                                ? "bg-primary/[0.12] text-primary"
                                : "text-muted-foreground hover:text-foreground"
                        )}
                    >
                        {mode === "files" ? "Files" : "Insights"}
                    </button>
                ))}
            </div>

            <div className="min-h-0 flex-1 overflow-hidden">
                {centreMode === "files" ? (
                    <Suspense fallback={<ViewerSkeleton />}>
                        <FileViewer repoData={repoData} />
                    </Suspense>
                ) : (
                    <InsightsPanel username={username} repo={repo} />
                )}
            </div>
        </div>
    )

    const assistant = <AiAssistant username={username} repo={repo} accountControl={accountControl} />

    return (
        <div className="h-screen overflow-hidden bg-background font-sans text-foreground">
            <RepoAnalyzer username={username} repo={repo} />

            {/*
              * Only the layout that fits is rendered. Both used to be, one hidden by
              * CSS, which ran a second chat and Insights panel unseen: duplicate
              * requests, and two chats writing the same saved conversation.
              */}
            {isDesktop ? (
            /*
              * Desktop: three resizable panes. Fixed ids: left to itself the library
              * names them with useId, and a page whose server ids differ from the
              * browser's (seen once on the live site) throws "No group found for id"
              * and takes the whole workspace down.
              */
            <div className="hidden h-full lg:block">
                <ResizablePanelGroup id="workspace" direction="horizontal" className="h-full w-full rounded-lg border-border">
                    <ResizablePanel
                        id="workspace-explorer"
                        order={1}
                        defaultSize={20}
                        minSize={15}
                        maxSize={30}
                        collapsible
                        onCollapse={() => setIsLeftCollapsed(true)}
                        onExpand={() => setIsLeftCollapsed(false)}
                        className={cn(isLeftCollapsed && "min-w-[50px] transition-all duration-300 ease-in-out")}
                    >
                        <div className="relative z-10 flex h-full flex-col border-r border-border">
                            {explorer}
                        </div>
                    </ResizablePanel>

                    <ResizableHandle id="workspace-handle-explorer" withHandle />

                    <ResizablePanel id="workspace-centre" order={2} defaultSize={50} minSize={30}>
                        <div className="relative z-10 flex h-full min-w-0 flex-col border-r border-border">
                            {centre}
                        </div>
                    </ResizablePanel>

                    <ResizableHandle id="workspace-handle-chat" withHandle />

                    <ResizablePanel id="workspace-chat" order={3} defaultSize={30} minSize={20} maxSize={50} collapsible>
                        <div className="flex h-full min-w-0 flex-col">{assistant}</div>
                    </ResizablePanel>
                </ResizablePanelGroup>
            </div>
            ) : (
            /*
             * Below lg: one pane at a time with a bottom switcher. Three resizable
             * columns are unusable on a phone, and hiding two of them entirely
             * would remove half the product.
             */
            <div className="flex h-full flex-col lg:hidden">
                {/* Which repository this is, and the way home — the explorer header that says so is a pane away. */}
                <header className="flex flex-none items-center gap-2 border-b border-border px-4 py-2.5 font-mono text-sm">
                    <Link
                        href="/"
                        aria-label="Back to CodeAtlas home"
                        className="flex-none text-muted-foreground transition-colors hover:text-primary"
                    >
                        <Home className="h-3.5 w-3.5" aria-hidden="true" />
                    </Link>
                    <span className="truncate">
                        <span className="text-primary">{username}</span>
                        <span className="text-faint"> / </span>
                        <span className="text-foreground">{repo}</span>
                    </span>
                </header>
                <div className="min-h-0 flex-1 overflow-hidden">
                    {mobilePane === "explorer" && explorer}
                    {mobilePane === "centre" && centre}
                    {mobilePane === "assistant" && assistant}
                </div>

                <nav
                    aria-label="Workspace panes"
                    className="flex flex-none border-t border-border bg-background"
                >
                    {MOBILE_PANES.map(({ id, label, icon: Icon }) => (
                        <button
                            key={id}
                            type="button"
                            onClick={() => setMobilePane(id)}
                            aria-current={mobilePane === id ? "page" : undefined}
                            className={cn(
                                "flex flex-1 flex-col items-center gap-1 py-2.5 text-[11px] transition-colors",
                                mobilePane === id ? "text-primary" : "text-muted-foreground"
                            )}
                        >
                            <Icon className="h-4 w-4" aria-hidden="true" />
                            {label}
                        </button>
                    ))}
                </nav>
            </div>
            )}
        </div>
    )
}
