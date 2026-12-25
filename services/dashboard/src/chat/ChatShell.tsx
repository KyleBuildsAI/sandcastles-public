/**
 * Chat shell for SandCastles - zinc palette, all actions wired.
 * Features: model selector with Auto, feedback with notes, retry,
 * edit, file attach (UI-ready), project/connections/MCP buttons.
 */

import { useState, useEffect, useRef, useCallback, useMemo } from "react"
import { useNavigate } from "react-router-dom"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { useIsMobile } from "../hooks/useIsMobile"
import { getSelectableModels } from "../lib/model-selection"
import { sendMessage, loadConversationMessages, submitFeedback, refineWithFlow, type ChatMessage, type FlowMeta } from "./sandcastles-runtime"
import { ContextHealthRing, type ContextHealth } from "./ContextHealthRing"
import { CanvasSidePanel, ArtifactCard, type Artifact } from "./CanvasSidePanel"
import { PlusMenu } from "./composer/PlusMenu"
import ModelBadges from "../components/ModelBadges"
import { ImageGenDialog } from "./composer/ImageGenDialog"
import { ScheduleQuickCreate } from "./composer/ScheduleQuickCreate"
import { useVoiceSettings, type VoiceSettings } from "./voice/useVoiceSettings"
import { MicButton } from "./voice/MicButton"
import { SpeakerButton } from "./voice/SpeakerButton"
import { VoiceSettingsPopover } from "./voice/VoiceSettingsPopover"
import { speak as ttsSpeak, stop as ttsStop } from "./voice/speechSynthesis"
import { ResizeHandle } from "./canvas/ResizeHandle"
import { useFileUploads } from "./files/useFileUploads"
import { AttachmentTray } from "./files/AttachmentTray"
import { DropOverlay } from "./files/DropOverlay"
import { MessageAttachmentBubble } from "./files/AttachmentBubble"
import type { FileValidationError } from "./files/types"

/**
 * Strip markdown syntax that should not be spoken (fences, link
 * brackets, emphasis markers). Preserves the prose so screen-reader
 * style readback flows naturally. Code blocks become "code block."
 */
function stripMarkdownForSpeech(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, " code block. ")
    .replace(/`[^`]+`/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_]{1,3}([^*_]+)[*_]{1,3}/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/\s+/g, " ")
    .trim()
}
import { useWebSocket } from "../hooks/useWebSocket"
import {
  MessageSquarePlus, Send, ListPlus, Copy, RotateCcw, Pencil, X,
  ThumbsUp, ThumbsDown, ArrowDown, Folder, ChevronDown, ChevronRight, Users, Bot,
  Sparkles, Plug, Puzzle, Paperclip, Check, Mail, Calendar, MessageSquare,
  HardDrive, Music, Home, BookOpen, Globe, PanelLeftClose, PanelLeftOpen, GitBranch, Search,
  Wand2, Loader2, Zap, FileText, Lock, Clock, Star, MoreVertical, FolderPlus, Archive, CalendarClock,
  PenLine, Lightbulb, CalendarDays, Link as LinkIcon2,
} from "../components/lucide"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"

// ===== Types =====

interface Conversation {
  id: string; title: string | null; updated_at: string; message_count: number
  // Folder + star metadata. starred chats render in a pinned section
  // at the top; project_id groups chats into collapsible folders.
  // project_name/slug come along for free in the GET response so the
  // sidebar doesn't need a follow-up join.
  starred?: boolean
  starred_at?: string | null
  archived?: boolean
  project_id?: string | null
  project_name?: string | null
  project_slug?: string | null
  // 'sandy-voice' for realtime voice chats, null/text otherwise. The sidebar
  // only ever requests source=text so voice conversations stay on /voice.
  source?: string | null
}
interface Project { id: string; name: string; slug: string; description: string | null }
interface ModelInfo { id: string; name: string; provider: string; tier: string; enabled: boolean; is_free?: boolean; favorited?: boolean; health_status?: string | null; capabilities?: string[] }
interface Integration { display_name: string; status: string; tools: Array<{ name: string }> }
interface McpServerSummary { id: string; name: string; description: string; category: string; status: string; enabled: boolean }

// ===== Greeting =====

function getGreeting(): string {
  const h = new Date().getHours()
  if (h < 12) return "Good morning"
  if (h < 17) return "Good afternoon"
  return "Good evening"
}

// ===== Markdown Renderer =====

function MarkdownContent({ content }: { content: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        p: ({ children }) => <p className="mb-3 last:mb-0 leading-relaxed">{children}</p>,
        h1: ({ children }) => <h1 className="text-xl font-bold mb-3 mt-4 text-sc-text">{children}</h1>,
        h2: ({ children }) => <h2 className="text-lg font-bold mb-2 mt-3 text-sc-text">{children}</h2>,
        h3: ({ children }) => <h3 className="text-base font-bold mb-2 mt-3 text-sc-text">{children}</h3>,
        ul: ({ children }) => <ul className="list-disc pl-5 mb-3 space-y-1">{children}</ul>,
        ol: ({ children }) => <ol className="list-decimal pl-5 mb-3 space-y-1">{children}</ol>,
        li: ({ children }) => <li className="leading-relaxed">{children}</li>,
        blockquote: ({ children }) => (
          <blockquote className="border-l-2 border-sc-accent pl-4 my-3 text-sc-muted italic">{children}</blockquote>
        ),
        code: ({ className, children, ...props }) => {
          const isBlock = className?.includes("language-")
          if (isBlock) {
            return (
              <div className="my-3 rounded-lg overflow-hidden">
                <div className="bg-sc-code-bg px-3 py-1.5 text-xs text-sc-dim border-b border-sc-border flex items-center justify-between">
                  <span>{className?.replace("language-", "") || "code"}</span>
                  <button onClick={() => navigator.clipboard.writeText(String(children)).catch(() => {})} className="text-sc-dim hover:text-sc-text transition-colors" title="Copy code"><Copy size={12} /></button>
                </div>
                <pre className="bg-sc-code-bg p-4 overflow-x-auto"><code className="text-sm text-sc-text font-mono" {...props}>{children}</code></pre>
              </div>
            )
          }
          return <code className="bg-sc-elevated px-1.5 py-0.5 rounded text-sm text-sc-accent font-mono" {...props}>{children}</code>
        },
        pre: ({ children }) => <>{children}</>,
        a: ({ href, children }) => <a href={href} className="text-sc-verb-cyan hover:underline" target="_blank" rel="noopener noreferrer">{children}</a>,
        table: ({ children }) => <div className="my-3 overflow-x-auto rounded-lg border border-sc-border"><table className="w-full text-sm">{children}</table></div>,
        th: ({ children }) => <th className="text-left px-3 py-2 bg-sc-surface text-sc-muted font-medium border-b border-sc-border">{children}</th>,
        td: ({ children }) => <td className="px-3 py-2 border-b border-sc-border text-sc-text">{children}</td>,
        hr: () => <hr className="my-4 border-sc-border" />,
      }}
    >
      {content}
    </ReactMarkdown>
  )
}

// ===== Sidebar =====
//
// Three sections, top to bottom:
//   1. Starred - chats with starred=true, sorted by starred_at DESC.
//   2. Folders - one collapsible block per project; chats in that
//      project that are NOT starred. "+ New folder" at section head.
//   3. Unfiled - everything else (no project, not starred).
// Starred chats appear ONLY in the Starred section (with a folder
// badge if they belong to one) so a chat can't show up twice.
//
// Per-row affordances: star toggle (filled when starred, outline
// otherwise) + kebab menu with "Move to folder…". Both call
// PATCH /v1/conversations/:id and invalidate the conversations
// query so the sidebar re-renders within a tick.

/**
 * Compact pill in the chat header showing the conversation's
 * artifact count + a quick-pick dropdown. Only renders when at
 * least one artifact exists for the chat AND the Canvas panel is
 * closed. Clicking the pill opens the most recent artifact;
 * clicking a list item opens that one.
 */
function ArtifactsHeaderButton({ artifacts, onOpen }: {
  artifacts: Array<{ id: string; title: string; artifact_type: string; updated_at: string }>
  onOpen: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const sorted = [...artifacts].sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())
  return (
    <div className="relative shrink-0">
      <button
        onClick={() => { if (sorted.length === 1) onOpen(sorted[0].id); else setOpen((o) => !o) }}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sc-elevated border border-sc-border text-sc-text text-[10px] font-medium hover:bg-sc-surface"
        title="Artifacts in this conversation"
      >
        Artifacts
        <span className="tabular-nums text-sc-muted">{artifacts.length}</span>
      </button>
      {open && sorted.length > 1 && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute top-full right-0 mt-1.5 w-72 bg-sc-elevated border border-sc-border rounded-lg shadow-lg z-50 max-h-72 overflow-y-auto">
            <div className="px-2 py-1 text-[10px] uppercase tracking-wide text-sc-dim border-b border-sc-border">Artifacts in this chat</div>
            {sorted.map((a) => (
              <button
                key={a.id}
                onClick={() => { onOpen(a.id); setOpen(false) }}
                className="w-full text-left px-2 py-1.5 hover:bg-sc-surface"
              >
                <div className="text-xs text-sc-text truncate">{a.title}</div>
                <div className="text-[10px] text-sc-dim flex items-center gap-1.5">
                  <span className="px-1 py-0.5 rounded bg-sc-bg text-sc-muted">{a.artifact_type}</span>
                  <span>{new Date(a.updated_at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
                </div>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

interface MessageSearchHit {
  message_id: string | null
  conversation_id: string
  conversation_title: string | null
  role: string
  snippet: string
  created_at: string
  match_kind: "title" | "message" | "semantic"
}

// The search endpoint wraps matched terms in U+E000/U+E001 sentinels. Render
// those spans highlighted and everything else as plain text - no HTML, so
// message content can never inject markup.
function HighlightedSnippet({ text }: { text: string }) {
  const parts = text.split(/\uE000([^\uE001]*)\uE001/)
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1
          ? <mark key={i} className="bg-sc-accent/25 text-sc-text rounded-sm px-0.5">{p}</mark>
          : <span key={i}>{p}</span>,
      )}
    </>
  )
}

/** Message full-text search results, shown in place of the sidebar sections
 *  whenever the search box has a query. Each row opens its conversation. */
function SearchResults({ results, loading, query, onOpen }: {
  results: MessageSearchHit[]
  loading: boolean
  query: string
  onOpen: (conversationId: string) => void
}) {
  if (loading && results.length === 0) {
    return <div className="px-3 py-4 text-xs text-sc-dim">Searching…</div>
  }
  if (results.length === 0) {
    return <div className="px-3 py-4 text-xs text-sc-dim">No messages match “{query}”.</div>
  }
  return (
    <div>
      <div className="px-3 py-2 text-[10px] text-sc-dim uppercase tracking-wide">
        Results <span className="ml-1 tabular-nums text-sc-muted">{results.length}</span>
      </div>
      {results.map((r) => {
        const isTitle = r.match_kind === "title"
        return (
          <button
            key={r.conversation_id}
            onClick={() => onOpen(r.conversation_id)}
            className="w-full text-left px-3 py-2 border-b border-sc-border/30 hover:bg-sc-bg transition-colors"
          >
            <div className="text-xs text-sc-text truncate">
              {isTitle ? <HighlightedSnippet text={r.snippet} /> : (r.conversation_title || "Untitled")}
            </div>
            {!isTitle && (
              <div className="text-[11px] text-sc-dim mt-0.5 line-clamp-2 leading-snug"><HighlightedSnippet text={r.snippet} /></div>
            )}
            <div className="text-[10px] text-sc-meta mt-0.5">
              {isTitle ? "Title match" : (r.role === "user" ? "You" : "Assistant")} · {new Date(r.created_at).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" })}
              {r.match_kind === "semantic" && <span className="ml-1.5 px-1 py-px rounded bg-sc-accent/15 text-sc-accent">related</span>}
            </div>
          </button>
        )
      })}
    </div>
  )
}

function ChatSidebar({ conversations, activeId, activeFolderId, isMobile, onSelect, onSelectFolder, onNew, showArchived, onToggleArchived }: {
  conversations: Conversation[]
  activeId: string | null
  activeFolderId: string | null
  showArchived: boolean
  onToggleArchived: () => void
  /** When true, the sidebar renders full-viewport-width as a swipe
   *  pane (paired with the chat pane via scroll-snap on the parent
   *  container). When false, it renders the desktop fixed-width
   *  panel. The hover-only star/kebab affordances on conversation
   *  rows flip to always-visible on mobile since there's no hover. */
  isMobile: boolean
  onSelect: (id: string) => void
  onSelectFolder: (id: string) => void
  onNew: () => void
}) {
  const qc = useQueryClient()
  const { data: projData, refetch: refetchProjects } = useQuery({
    queryKey: ["projects"],
    queryFn: () => apiFetch<{ projects: Project[] }>("/v1/projects"),
  })
  const projects = projData?.projects ?? []

  // Message search - full-text over past messages. When active (>=2 chars),
  // the sidebar swaps its sections for result rows.
  const [search, setSearch] = useState("")
  const [debouncedSearch, setDebouncedSearch] = useState("")
  useEffect(() => {
    const id = setTimeout(() => setDebouncedSearch(search.trim()), 250)
    return () => clearTimeout(id)
  }, [search])
  const searching = debouncedSearch.length >= 2
  const { data: searchData, isFetching: searchLoading } = useQuery({
    queryKey: ["message-search", debouncedSearch],
    queryFn: () => apiFetch<{ results: MessageSearchHit[] }>(`/v1/conversations/search?q=${encodeURIComponent(debouncedSearch)}`),
    enabled: searching,
  })
  const searchResults = searchData?.results ?? []

  // Mutations - both invalidate the conversation list so the sidebar
  // updates within the same tick instead of waiting on a refetch.
  const patchConv = useMutation({
    mutationFn: (input: { id: string; body: Partial<Pick<Conversation, "starred" | "project_id" | "archived">> }) =>
      apiFetch<Conversation>(`/v1/conversations/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify(input.body),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["conversations"] }),
  })

  const createProject = useMutation({
    mutationFn: (name: string) =>
      apiFetch<{ project: Project }>("/v1/projects", {
        method: "POST",
        body: JSON.stringify({ name, memory_scope: "isolated" }),
      }),
    onSuccess: () => refetchProjects(),
  })

  const onNewFolder = () => {
    const name = window.prompt("Folder name?")?.trim()
    if (!name) return
    createProject.mutate(name)
  }

  // Schedule chats keep their own legacy section at the bottom of
  // Unfiled (they're auto-created by the scheduler; users don't put
  // them in folders).
  const isScheduled = (c: Conversation) => c.title?.startsWith("Schedule: ") === true

  const starred = conversations
    .filter((c) => c.starred)
    .sort((a, b) => (new Date(b.starred_at ?? 0).getTime()) - (new Date(a.starred_at ?? 0).getTime()))

  const byProject = new Map<string, Conversation[]>()
  for (const c of conversations) {
    if (c.starred) continue
    if (!c.project_id) continue
    const list = byProject.get(c.project_id) ?? []
    list.push(c); byProject.set(c.project_id, list)
  }

  const unfiled = conversations.filter((c) => !c.starred && !c.project_id && !isScheduled(c))
  const scheduled = conversations.filter((c) => !c.starred && !c.project_id && isScheduled(c))

  return (
    <div className={`sc-chrome ${isMobile ? "w-screen" : "w-64 border-r border-sc-border"} bg-sc-surface flex flex-col shrink-0 h-full`}>
      <div className="p-3 border-b border-sc-border space-y-2">
        <button onClick={onNew} className="flex items-center gap-2 w-full px-3 py-2 rounded-xl bg-sc-accent/15 hover:bg-sc-accent/25 text-sc-accent border border-sc-accent/25 text-sm font-medium transition-all">
          <MessageSquarePlus size={16} /> New Chat
        </button>
        <div className="relative">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-sc-dim pointer-events-none" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search messages…"
            aria-label="Search messages"
            className="w-full pl-8 pr-7 py-1.5 rounded-lg bg-sc-elevated border border-sc-border text-xs text-sc-text placeholder:text-sc-dim focus:border-sc-accent outline-none"
          />
          {search && (
            <button onClick={() => setSearch("")} title="Clear search" className="absolute right-2 top-1/2 -translate-y-1/2 text-sc-dim hover:text-sc-text">
              <X size={12} />
            </button>
          )}
        </div>
        <button onClick={onToggleArchived} className={`flex items-center gap-2 w-full px-3 py-1.5 rounded-lg text-xs transition-colors ${showArchived ? "bg-sc-hover text-sc-text" : "text-sc-muted hover:text-sc-text hover:bg-sc-hover"}`}>
          <Archive size={14} /> {showArchived ? "Back to chats" : "Archived"}
        </button>
      </div>
      <div className="flex-1 overflow-y-auto chat-thread-scroll">
        {searching ? (
          <SearchResults
            results={searchResults}
            loading={searchLoading}
            query={debouncedSearch}
            onOpen={(id) => { onSelect(id); setSearch("") }}
          />
        ) : (
        <>
        {/* Starred */}
        {starred.length > 0 && (
          <div>
            <div className="px-3 py-2 text-[10px] text-sc-dim uppercase tracking-wide flex items-center gap-1.5">
              <Star size={10} className="text-sc-accent" fill="currentColor" /> Starred
              <span className="ml-auto tabular-nums text-sc-muted">{starred.length}</span>
            </div>
            {starred.map((c) => (
              <ConvRow key={c.id} c={c} activeId={activeId} onSelect={onSelect} projects={projects} patchConv={patchConv} isMobile={isMobile} />
            ))}
          </div>
        )}

        {/* Folders */}
        <div className={starred.length > 0 ? "border-t border-sc-border/60 mt-1" : ""}>
          <div className="px-3 py-2 text-[10px] text-sc-dim uppercase tracking-wide flex items-center gap-1.5">
            <Folder size={10} /> Folders
            <button
              onClick={onNewFolder}
              title="Create a new folder (project)"
              className="ml-auto inline-flex items-center gap-1 text-[10px] text-sc-accent hover:text-sc-text"
              disabled={createProject.isPending}
            >
              <FolderPlus size={11} /> {createProject.isPending ? "Creating…" : "New"}
            </button>
          </div>
          {projects.length === 0 ? (
            <div className="px-3 py-2 text-[11px] text-sc-dim leading-snug">No folders yet. Click <span className="text-sc-text">New</span> above to create one.</div>
          ) : (
            projects.map((p) => (
              <FolderRow
                key={p.id}
                project={p}
                conversations={byProject.get(p.id) ?? []}
                activeId={activeId}
                activeFolderId={activeFolderId}
                onSelect={onSelect}
                onSelectFolder={onSelectFolder}
                allProjects={projects}
                patchConv={patchConv}
                isMobile={isMobile}
              />
            ))
          )}
        </div>

        {/* Recent (ungrouped chats) */}
        {unfiled.length > 0 && (
          <div className="border-t border-sc-border/60 mt-1">
            <div className="px-3 py-2 text-[10px] text-sc-dim uppercase tracking-wide">Recent <span className="ml-1 tabular-nums text-sc-muted">{unfiled.length}</span></div>
            {unfiled.map((c) => (
              <ConvRow key={c.id} c={c} activeId={activeId} onSelect={onSelect} projects={projects} patchConv={patchConv} isMobile={isMobile} />
            ))}
          </div>
        )}

        {/* Scheduled (legacy auto-created by the scheduler) */}
        {scheduled.length > 0 && (
          <div className="border-t border-sc-border/60 mt-1">
            <div className="px-3 py-2 text-[10px] text-sc-dim uppercase tracking-wide">Scheduled</div>
            {scheduled.map((c) => (
              <ConvRow key={c.id} c={c} activeId={activeId} onSelect={onSelect} projects={projects} patchConv={patchConv} isMobile={isMobile} />
            ))}
          </div>
        )}
        </>
        )}
      </div>
    </div>
  )
}

/** Single conversation row with star toggle + kebab menu. */
function ConvRow({ c, activeId, onSelect, projects, patchConv, isMobile }: {
  c: Conversation
  activeId: string | null
  onSelect: (id: string) => void
  projects: Project[]
  patchConv: { mutate: (input: { id: string; body: Partial<Pick<Conversation, "starred" | "project_id" | "archived">> }) => void }
  isMobile: boolean
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const isActive = activeId === c.id

  return (
    <div className={`group relative border-b border-sc-border/30 hover:bg-sc-bg transition-colors ${isActive ? "bg-sc-bg" : ""}`}>
      <button onClick={() => onSelect(c.id)} className="w-full text-left px-3 py-2.5 pr-12">
        <div className="text-sm text-sc-text truncate">{c.title || "Untitled"}</div>
        <div className="text-xs text-sc-dim flex items-center gap-1.5">
          <span>{c.message_count} messages</span>
          {/* Folder badge - shown on starred rows so the user can see
              which folder they belong to without leaving Starred. */}
          {c.starred && c.project_name && (
            <span className="inline-flex items-center gap-0.5 text-[10px] text-sc-muted">
              · <Folder size={9} /> {c.project_name}
            </span>
          )}
        </div>
      </button>

      {/* Star toggle (always visible when starred; shown on hover otherwise) */}
      <button
        onClick={(e) => { e.stopPropagation(); patchConv.mutate({ id: c.id, body: { starred: !c.starred } }) }}
        title={c.starred ? "Unstar" : "Star - pin this chat to the top"}
        className={`absolute right-7 top-2.5 p-1 rounded transition-opacity ${
          c.starred ? "opacity-100 text-sc-accent" : (isMobile ? "opacity-100 text-sc-muted" : "opacity-0 group-hover:opacity-100 text-sc-muted hover:text-sc-accent")
        }`}
      >
        <Star size={12} fill={c.starred ? "currentColor" : "none"} />
      </button>

      {/* Kebab menu */}
      <button
        onClick={(e) => { e.stopPropagation(); setMenuOpen((o) => !o) }}
        title="More"
        className={`absolute right-1.5 top-2.5 p-1 rounded text-sc-muted hover:text-sc-text ${isMobile ? "opacity-100" : "opacity-0 group-hover:opacity-100"}`}
      >
        <MoreVertical size={12} />
      </button>
      {menuOpen && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} />
          <div className="absolute right-1.5 top-9 z-50 w-48 bg-sc-elevated border border-sc-border rounded-lg shadow-lg py-1 text-sm">
            <button
              onClick={(e) => { e.stopPropagation(); patchConv.mutate({ id: c.id, body: { starred: !c.starred } }); setMenuOpen(false) }}
              className="w-full text-left px-3 py-1.5 hover:bg-sc-surface text-sc-text"
            >
              {c.starred ? "Unstar" : "Star"}
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); patchConv.mutate({ id: c.id, body: { archived: !c.archived } }); setMenuOpen(false) }}
              className="w-full text-left px-3 py-1.5 hover:bg-sc-surface text-sc-text"
            >
              {c.archived ? "Unarchive" : "Archive"}
            </button>
            <div className="border-t border-sc-border my-1" />
            <div className="px-3 py-1 text-[10px] text-sc-dim uppercase tracking-wide">Move to folder</div>
            <button
              onClick={(e) => { e.stopPropagation(); patchConv.mutate({ id: c.id, body: { project_id: null } }); setMenuOpen(false) }}
              className="w-full text-left px-3 py-1.5 hover:bg-sc-surface text-sc-text flex items-center justify-between"
            >
              <span className="text-sc-muted">No folder</span>
              {!c.project_id && <Check size={12} className="text-sc-accent" />}
            </button>
            {projects.map((p) => (
              <button
                key={p.id}
                onClick={(e) => { e.stopPropagation(); patchConv.mutate({ id: c.id, body: { project_id: p.id } }); setMenuOpen(false) }}
                className="w-full text-left px-3 py-1.5 hover:bg-sc-surface text-sc-text flex items-center justify-between"
              >
                <span className="truncate">{p.name}</span>
                {c.project_id === p.id && <Check size={12} className="text-sc-accent" />}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

/** Collapsible folder header + nested rows. The chevron toggles
 *  expansion; the folder name + body opens the folder VIEW in the
 *  center pane (where the chat thread normally lives). Two click
 *  targets so users can browse without losing chat focus, or open
 *  the workspace landing page when they want it. */
function FolderRow({ project, conversations, activeId, activeFolderId, onSelect, onSelectFolder, allProjects, patchConv, isMobile }: {
  project: Project
  conversations: Conversation[]
  activeId: string | null
  activeFolderId: string | null
  onSelect: (id: string) => void
  onSelectFolder: (id: string) => void
  allProjects: Project[]
  patchConv: { mutate: (input: { id: string; body: Partial<Pick<Conversation, "starred" | "project_id" | "archived">> }) => void }
  isMobile: boolean
}) {
  // Default-open when the active chat OR the active folder view
  // lives inside this folder, so navigation never lands on a hidden
  // row and the user always sees their context.
  const [open, setOpen] = useState(() =>
    conversations.some((c) => c.id === activeId) || activeFolderId === project.id
  )
  const isActiveFolder = activeFolderId === project.id
  return (
    <div>
      <div className={`flex items-center gap-1 hover:bg-sc-bg ${isActiveFolder ? "bg-sc-bg" : ""}`}>
        <button
          onClick={() => setOpen((o) => !o)}
          title={open ? "Collapse" : "Expand"}
          className="px-2 py-2 text-sc-muted hover:text-sc-text"
        >
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </button>
        <button
          onClick={() => { onSelectFolder(project.id); setOpen(true) }}
          title={`Open ${project.name} folder`}
          className="flex-1 flex items-center gap-1.5 py-2 pr-3 text-left"
        >
          <Folder size={12} className={isActiveFolder ? "text-sc-accent" : "text-sc-muted"} />
          <span className={`text-sm truncate ${isActiveFolder ? "text-sc-text font-medium" : "text-sc-text"}`}>{project.name}</span>
          <span className="ml-auto text-[10px] tabular-nums text-sc-muted">{conversations.length}</span>
        </button>
      </div>
      {open && (
        conversations.length === 0 ? (
          <div className="px-6 py-1.5 text-[11px] text-sc-dim italic">empty - drop chats here from the kebab menu</div>
        ) : (
          conversations.map((c) => (
            <div key={c.id} className="pl-3">
              <ConvRow c={c} activeId={activeId} onSelect={onSelect} projects={allProjects} patchConv={patchConv} isMobile={isMobile} />
            </div>
          ))
        )
      )}
    </div>
  )
}

/**
 * Folder landing view rendered in the center pane (replaces the
 * chat thread when no chat is active and a folder is selected).
 * Shows the folder name + chat count + the chats inside as
 * clickable cards; clicking a chat hands focus back to the normal
 * chat thread.
 */
function FolderView({ project, conversations, onSelectChat, onNewChat, onUnselectFolder }: {
  project: Project
  conversations: Conversation[]
  onSelectChat: (id: string) => void
  onNewChat: () => void
  onUnselectFolder: () => void
}) {
  return (
    <div className="flex-1 overflow-y-auto chat-thread-scroll">
      <div className="max-w-3xl mx-auto px-4 py-8">
        <div className="flex items-start justify-between mb-6 gap-3">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-1.5 text-[11px] uppercase tracking-wide text-sc-dim">
              <Folder size={11} /> Folder
            </div>
            <h1 className="text-2xl font-semibold text-sc-text">{project.name}</h1>
            {project.description && (
              <p className="text-sm text-sc-dim mt-1.5 leading-relaxed">{project.description}</p>
            )}
            <div className="text-xs text-sc-muted mt-2 tabular-nums">
              {conversations.length} chat{conversations.length === 1 ? "" : "s"}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={onUnselectFolder}
              title="Close folder view"
              className="p-1.5 rounded-lg text-sc-muted hover:text-sc-text hover:bg-sc-surface"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <button
          onClick={onNewChat}
          className="w-full mb-4 flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-sc-accent text-white text-sm font-medium hover:brightness-110 transition-all"
        >
          <MessageSquarePlus size={15} /> New chat in {project.name}
        </button>

        {conversations.length === 0 ? (
          <div className="rounded-xl border border-dashed border-sc-border bg-sc-surface/40 p-8 text-center">
            <Folder size={28} className="mx-auto text-sc-muted mb-2" />
            <p className="text-sm text-sc-text font-medium">This folder is empty.</p>
            <p className="text-xs text-sc-dim mt-1">Start a new chat above, or move existing chats here from the kebab menu.</p>
          </div>
        ) : (
          <div className="space-y-2">
            {conversations.map((c) => (
              <button
                key={c.id}
                onClick={() => onSelectChat(c.id)}
                className="w-full text-left p-3 rounded-xl border border-sc-border bg-sc-surface/40 hover:bg-sc-surface hover:border-sc-border/80 transition-colors"
              >
                <div className="flex items-center gap-2">
                  <div className="flex-1 min-w-0">
                    <div className="text-sm text-sc-text font-medium truncate">{c.title || "Untitled"}</div>
                    <div className="text-xs text-sc-dim mt-0.5">
                      {c.message_count} message{c.message_count === 1 ? "" : "s"} · last activity {formatRelative(c.updated_at)}
                    </div>
                  </div>
                  {c.starred && <Star size={13} className="text-sc-accent shrink-0" fill="currentColor" />}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function formatRelative(iso: string): string {
  const t = new Date(iso).getTime()
  if (!isFinite(t)) return ""
  const diff = Date.now() - t
  if (diff < 60_000) return "just now"
  const m = Math.floor(diff / 60_000); if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60); if (h < 24) return `${h}h ago`
  const d = Math.floor(h / 24); if (d < 7) return `${d}d ago`
  return new Date(iso).toLocaleDateString()
}

// ===== Project Button =====

function ProjectButton({ activeProject, onSelect }: { activeProject: string | null; onSelect: (slug: string | null) => void }) {
  const [open, setOpen] = useState(false)
  const { data } = useQuery({ queryKey: ["projects"], queryFn: () => apiFetch<{ projects: Project[] }>("/v1/projects") })
  const projects = data?.projects ?? []
  const activeName = projects.find((p) => p.slug === activeProject)?.name

  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)}
        className={`p-1.5 transition-colors rounded-lg ${activeProject ? "text-sc-accent bg-sc-accent/10" : "text-sc-muted hover:text-sc-text"}`}
        title={activeProject ? `Project: ${activeName}` : "Select project"}
      >
        <Folder size={18} />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute bottom-full left-0 mb-2 w-56 bg-sc-elevated border border-sc-border rounded-xl shadow-lg z-50 py-1">
            <div className="text-xs text-sc-dim uppercase tracking-wide px-3 py-1 mb-1">Projects</div>
            {/* None option */}
            <button onClick={() => { onSelect(null); setOpen(false) }} className="w-full text-left px-3 py-2 text-sm text-sc-text hover:bg-sc-surface transition-colors flex items-center justify-between">
              <span className="text-sc-muted">None</span>
              {!activeProject && <Check size={14} className="text-sc-accent" />}
            </button>
            {projects.map((p) => (
              <button key={p.id} onClick={() => { onSelect(p.slug); setOpen(false) }} className="w-full text-left px-3 py-2 text-sm text-sc-text hover:bg-sc-surface transition-colors flex items-center justify-between">
                <span>{p.name}</span>
                {p.slug === activeProject && <Check size={14} className="text-sc-accent" />}
              </button>
            ))}
            <div className="border-t border-sc-border mt-1 pt-1">
              <a href="/projects" className="block px-3 py-1.5 text-sm text-sc-accent hover:underline">Manage projects →</a>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

// ===== Model Selector (with Auto) =====

function ModelSelector({ value, onChange, effort, onEffortChange }: {
  value: string; onChange: (v: string) => void;
  effort: EffortLevel; onEffortChange: (v: EffortLevel) => void;
}) {
  const [open, setOpen] = useState(false)
  const navigate = useNavigate()
  const { data } = useQuery({ queryKey: ["models-dashboard"], queryFn: () => apiFetch<{ models: ModelInfo[] }>("/v1/models/dashboard") })
  const allModels = data?.models ?? []

  // Bug fix: Chat must show ONLY favorited models. The Models page is
  // the only surface that gets the full discovery list. Disabled models
  // are dropped here too - selectable surfaces don't want to offer
  // models the router will refuse.
  const favorites = getSelectableModels(allModels, { excludeDisabled: true, excludeUnhealthy: true })

  // Any enabled+healthy model is selectable; favorites just sort first.
  const hasFavorites = favorites.length > 0

  const displayName = value === "auto"
    ? "Auto"
    : (allModels.find((m) => m.name === value)?.name ?? value)

  // Intelligence (reasoning effort) is folded into this dropdown so the
  // header is a single model button. Auto is treated as reasoning-capable.
  const reasoningSupported = value === "auto" || modelSupportsReasoning(allModels.find((m) => m.name === value))
  const effortLabel = (EFFORT_OPTIONS.find((o) => o.value === effort) ?? EFFORT_OPTIONS[0]).label

  return (
    <div className="relative">
      <button onClick={() => setOpen(!open)} title={displayName} className="flex items-center gap-2 min-w-0 max-w-full px-3 py-1.5 rounded-full bg-sc-surface border border-sc-border hover:bg-sc-elevated transition-colors">
        <Sparkles size={14} className="shrink-0 text-sc-accent" />
        <span className="text-sm font-medium text-sc-text truncate max-w-[14rem] sm:max-w-[20rem]">{displayName}</span>
        {reasoningSupported && (
          <span className="flex items-center gap-0.5 shrink-0 whitespace-nowrap text-xs text-sc-muted border-l border-sc-border pl-1.5" title={`Intelligence: ${effortLabel}`}>
            <Zap size={11} className="text-sc-accent" />{effortLabel}
          </span>
        )}
        <ChevronDown size={14} className="shrink-0 text-sc-muted" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute top-full right-0 mt-2 w-72 bg-sc-elevated border border-sc-border rounded-xl shadow-lg z-50 max-h-[70vh] flex flex-col">
            <div className="overflow-y-auto py-1 chat-thread-scroll">
            {/* Auto - always available regardless of favorites */}
            <button onClick={() => { onChange("auto"); setOpen(false) }} className="w-full text-left px-3 py-2 hover:bg-sc-surface transition-colors flex items-center justify-between">
              <div>
                <div className="text-sm text-sc-text font-medium">Auto</div>
                <div className="text-xs text-sc-dim">Routing engine picks the best model</div>
              </div>
              {value === "auto" && <Check size={14} className="text-sc-accent" />}
            </button>
            <div className="border-t border-sc-border my-1" />

            {!hasFavorites ? (
              // Empty only when there are genuinely no enabled+healthy models.
              <div className="px-4 py-5 text-center">
                <Star size={18} className="mx-auto text-sc-muted mb-2" />
                <div className="text-sm text-sc-text font-medium">No models available</div>
                <p className="text-xs text-sc-dim mt-1 leading-relaxed">
                  Enable a model in the Models section to use Chat.
                </p>
                <button
                  onClick={() => { setOpen(false); navigate("/models") }}
                  className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-sc-accent/15 text-sc-accent border border-sc-accent/30 hover:bg-sc-accent/25 transition-colors"
                >
                  <Star size={11} fill="currentColor" /> Open Models
                </button>
              </div>
            ) : (
              <>
                {/* Favorites first (pinned), then every other model. */}
                {favorites.some((m) => m.favorited) && (
                  <div className="px-3 py-2 text-xs text-sc-dim uppercase tracking-wide flex items-center gap-1">
                    <Star size={10} className="text-sc-accent" fill="currentColor" /> Favorites
                  </div>
                )}
                {favorites.filter((m) => m.favorited).map((m) => (
                  <button key={m.name} onClick={() => { onChange(m.name); setOpen(false) }} className="w-full text-left px-3 py-2 hover:bg-sc-surface transition-colors flex items-center justify-between">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <Star size={11} className="text-sc-accent shrink-0" fill="currentColor" />
                        <span className="text-sm text-sc-text truncate">{m.name}</span>
                        {m.is_free && (
                          <span className="shrink-0 text-[9px] px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-medium uppercase tracking-wide">Free</span>
                        )}
                      </div>
                      <div className="text-xs text-sc-dim capitalize flex items-center gap-1.5">{m.tier} <ModelBadges model={m.name} max={3} /></div>
                    </div>
                    {m.name === value && <Check size={14} className="text-sc-accent shrink-0 ml-2" />}
                  </button>
                ))}
                {favorites.some((m) => !m.favorited) && (
                  <div className="px-3 py-2 text-xs text-sc-dim uppercase tracking-wide">All models</div>
                )}
                {favorites.filter((m) => !m.favorited).map((m) => (
                  <button key={m.name} onClick={() => { onChange(m.name); setOpen(false) }} className="w-full text-left px-3 py-2 hover:bg-sc-surface transition-colors flex items-center justify-between">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-sm text-sc-text truncate">{m.name}</span>
                        {m.is_free && (
                          <span className="shrink-0 text-[9px] px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-medium uppercase tracking-wide">Free</span>
                        )}
                      </div>
                      <div className="text-xs text-sc-dim capitalize flex items-center gap-1.5">{m.tier} <ModelBadges model={m.name} max={3} /></div>
                    </div>
                    {m.name === value && <Check size={14} className="text-sc-accent shrink-0 ml-2" />}
                  </button>
                ))}
                <div className="border-t border-sc-border my-1" />
                <button
                  onClick={() => { setOpen(false); navigate("/models") }}
                  className="w-full text-left px-3 py-2 hover:bg-sc-surface transition-colors text-xs text-sc-muted hover:text-sc-text inline-flex items-center gap-1.5"
                >
                  <Star size={10} /> Manage favorites in Models
                </button>
              </>
            )}
            </div>

            {/* Intelligence (reasoning effort) — folded into the model
                dropdown so the header is a single button, not two. Pinned
                as a footer so it stays visible above the scrolling model
                list. Selecting a level does not close the menu. */}
            <div className="shrink-0 border-t border-sc-border py-1">
            <div className="px-3 py-2 text-xs text-sc-dim uppercase tracking-wide flex items-center gap-1">
              <Zap size={10} className="text-sc-accent" /> Intelligence
            </div>
            {reasoningSupported ? (
              <>
                {EFFORT_OPTIONS.map((o) => (
                  <button key={o.value} onClick={() => onEffortChange(o.value)} className="w-full text-left px-3 py-2 hover:bg-sc-surface transition-colors flex items-center justify-between">
                    <div>
                      <div className="text-sm text-sc-text font-medium">{o.label}</div>
                      <div className="text-xs text-sc-dim">{o.desc}</div>
                    </div>
                    {o.value === effort && <Check size={14} className="text-sc-accent" />}
                  </button>
                ))}
                {value === "auto" && (
                  <div className="mx-2 my-1 px-2 py-1.5 rounded-lg bg-sc-surface text-[11px] text-sc-dim leading-snug">
                    Applies when Auto routes to a reasoning-capable model.
                  </div>
                )}
              </>
            ) : (
              <div className="px-3 pb-2 text-[11px] text-sc-dim leading-snug">This model doesn't use thinking levels.</div>
            )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}

// ===== Thinking-effort selector =====

export type EffortLevel = "low" | "medium" | "high" | "max"

const EFFORT_OPTIONS: Array<{ value: EffortLevel; label: string; desc: string }> = [
  { value: "low", label: "Low", desc: "Fast, light reasoning" },
  { value: "medium", label: "Medium", desc: "Balanced reasoning" },
  { value: "high", label: "High", desc: "Deep, thorough reasoning" },
  { value: "max", label: "Max", desc: "Highest the model supports" },
]

/** A model can accept a thinking level when its registry capabilities
 *  include "thinking" (Anthropic) or "reasoning" (OpenAI o-series/gpt-5,
 *  DeepSeek-R1, etc). "auto" is treated as capable - the routed model
 *  usually is, and the server drops the param when it isn't. */
export function modelSupportsReasoning(m: ModelInfo | undefined | null): boolean {
  const caps = m?.capabilities ?? []
  return caps.includes("thinking") || caps.includes("reasoning")
}

// ===== Connections Menu =====

const CONNECTION_ICONS: Record<string, typeof Globe> = {
  Gmail: Mail, "Google Calendar": Calendar, Telegram: MessageSquare, Discord: MessageSquare,
  "Google Drive": HardDrive, Dropbox: HardDrive, Spotify: Music, HomeAssistant: Home, Notion: BookOpen, Obsidian: BookOpen,
}

function ConnectionsMenu() {
  const [open, setOpen] = useState(false)
  const { data } = useQuery({ queryKey: ["integrations"], queryFn: () => apiFetch<{ integrations: Integration[] }>("/v1/integrations") })
  const integrations = data?.integrations ?? []
  const [localEnabled, setLocalEnabled] = useState<Record<string, boolean>>({})
  useEffect(() => {
    if (integrations.length > 0 && Object.keys(localEnabled).length === 0) {
      const initial: Record<string, boolean> = {}; for (const i of integrations) initial[i.display_name] = i.status === "connected"; setLocalEnabled(initial)
    }
  }, [integrations, localEnabled])
  return (
    <div className="relative">
      <button onClick={() => setOpen(!open)} className="p-1.5 text-sc-muted hover:text-sc-text transition-colors" title="Connections"><Plug size={18} /></button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute bottom-full left-0 mb-2 w-64 bg-sc-elevated border border-sc-border rounded-xl shadow-lg z-50 p-2">
            <div className="text-xs text-sc-dim uppercase tracking-wide px-2 py-1 mb-1">Connections</div>
            {integrations.map((intg) => {
              const Icon = CONNECTION_ICONS[intg.display_name] ?? Globe; const enabled = localEnabled[intg.display_name] ?? false
              return (
                <div key={intg.display_name} className="flex items-center justify-between px-2 py-2 rounded-lg hover:bg-sc-surface transition-colors">
                  <div className="flex items-center gap-2"><Icon size={16} className="text-sc-muted" /><span className="text-sm text-sc-text">{intg.display_name}</span></div>
                  <button onClick={() => setLocalEnabled((prev) => ({ ...prev, [intg.display_name]: !enabled }))} className={`w-8 h-4 rounded-full transition-colors relative ${enabled ? "bg-sc-accent" : "bg-sc-border-strong"}`}>
                    <div className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-transform ${enabled ? "left-4" : "left-0.5"}`} />
                  </button>
                </div>
              )
            })}
            {integrations.length === 0 && <div className="px-2 py-2 text-sm text-sc-dim">No connections configured</div>}
            <div className="border-t border-sc-border mt-1 pt-1"><a href="/integrations" className="block px-2 py-1.5 text-sm text-sc-accent hover:underline">Manage connections →</a></div>
          </div>
        </>
      )}
    </div>
  )
}

// ===== MCP Button =====

function McpButton({ assistantSlug }: { assistantSlug: string }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")

  const { data: allData } = useQuery({ queryKey: ["mcp-all-chat"], queryFn: () => apiFetch<{ servers: McpServerSummary[] }>("/v1/mcp") })
  const servers = allData?.servers ?? []

  const isRealAssistant = assistantSlug !== "auto" && assistantSlug !== "none"
  const { data: assignedData } = useQuery({
    queryKey: ["assistant-mcps", assistantSlug],
    queryFn: () => apiFetch<{ mcps: { id: string }[] }>(`/v1/assistants/${assistantSlug}/mcps`),
    enabled: isRealAssistant && open,
  })
  const assigned = new Set((assignedData?.mcps ?? []).map((m) => m.id))

  const filtered = search.trim()
    ? servers.filter((s) => s.name.toLowerCase().includes(search.toLowerCase()) || s.category.toLowerCase().includes(search.toLowerCase()))
    : servers

  const toggleMcp = useMutation({
    mutationFn: (mcpId: string) => {
      const next = new Set(assigned)
      if (next.has(mcpId)) next.delete(mcpId); else next.add(mcpId)
      return apiFetch(`/v1/assistants/${assistantSlug}/mcps`, { method: "PUT", body: JSON.stringify({ mcp_ids: [...next] }) })
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["assistant-mcps", assistantSlug] }),
  })

  return (
    <div className="relative">
      <button onClick={() => setOpen(!open)} className="p-1.5 text-sc-muted hover:text-sc-text transition-colors" title="MCP Servers">
        <Puzzle size={18} />
        {assigned.size > 0 && <span className="absolute -top-0.5 -right-0.5 w-3 h-3 bg-sc-completion rounded-full text-[8px] text-sc-bg flex items-center justify-center font-bold">{assigned.size}</span>}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => { setOpen(false); setSearch("") }} />
          <div className="absolute bottom-full left-0 mb-2 w-72 bg-sc-elevated border border-sc-border rounded-xl shadow-lg z-50 py-2">
            <div className="text-xs text-sc-dim uppercase tracking-wide px-3 py-1">MCP Servers{isRealAssistant && ` · ${assistantSlug}`}</div>
            <div className="px-2 pt-1 pb-1">
              <div className="relative">
                <Search size={12} className="absolute left-2 top-2 text-sc-dim" />
                <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search..." className="w-full bg-sc-surface border border-sc-border rounded px-2 py-1.5 pl-6 text-xs text-sc-text" autoFocus />
              </div>
            </div>
            <div className="max-h-52 overflow-y-auto">
              {filtered.map((s) => (
                <button
                  key={s.id}
                  onClick={() => isRealAssistant && toggleMcp.mutate(s.id)}
                  disabled={!isRealAssistant}
                  className="w-full text-left px-3 py-1.5 flex items-center gap-2 text-sm hover:bg-sc-surface transition-colors disabled:opacity-50"
                >
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${assigned.has(s.id) ? "bg-sc-completion" : "bg-sc-dim"}`} />
                  <span className="text-sc-text truncate flex-1">{s.name}</span>
                  <span className="text-[10px] text-sc-dim">{s.category}</span>
                </button>
              ))}
              {filtered.length === 0 && <div className="px-3 py-2 text-xs text-sc-dim">No MCPs found</div>}
            </div>
            {!isRealAssistant && <div className="px-3 py-1 text-[10px] text-sc-dim border-t border-sc-border mt-1 pt-1">Select a specific assistant to assign MCPs</div>}
            <div className="border-t border-sc-border mt-1 pt-1"><a href="/mcp" className="block px-3 py-1.5 text-sm text-sc-accent hover:underline">Manage MCP servers →</a></div>
          </div>
        </>
      )}
    </div>
  )
}

// ===== Assistant Selector =====

interface AssistantInfo { slug: string; name: string; description: string; is_default: boolean; favorite?: boolean; avatar_url?: string | null }

function AssistantAvatar({ url, name, size = 20 }: { url?: string | null; name: string; size?: number }) {
  if (url) return <img src={url} alt={name} className="rounded-full object-cover border border-sc-border shrink-0" style={{ width: size, height: size }} />
  return (
    <div className="rounded-full bg-gradient-to-br from-sc-accent to-purple-600 flex items-center justify-center text-white font-bold shrink-0 border border-sc-border"
      style={{ width: size, height: size, fontSize: Math.floor(size / 2) }}>
      {name.charAt(0).toUpperCase()}
    </div>
  )
}

function AssistantButton({ active, onSelect }: { active: string; onSelect: (slug: string) => void }) {
  const [open, setOpen] = useState(false)
  const { data } = useQuery({ queryKey: ["assistants"], queryFn: () => apiFetch<{ assistants: AssistantInfo[] }>("/v1/assistants") })
  const assistants = data?.assistants ?? []
  const activeAssistant = assistants.find((a) => a.slug === active)
  const activeName = activeAssistant?.name ?? "Assistant"
  const showAvatar = !!activeAssistant

  return (
    <div className="relative">
      <button onClick={() => setOpen(!open)}
        className="flex items-center gap-2 px-3 py-1.5 rounded-full bg-sc-surface border border-sc-border hover:bg-sc-elevated transition-colors max-w-[180px]"
        title={`Assistant: ${activeName}`}>
        {showAvatar && activeAssistant ? <AssistantAvatar url={activeAssistant.avatar_url} name={activeAssistant.name} size={18} /> : <Users size={15} className="text-sc-muted shrink-0" />}
        <span className="text-sm font-medium text-sc-text truncate">{activeName}</span>
        <ChevronDown size={14} className="text-sc-muted shrink-0" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute top-full left-0 mt-2 w-64 bg-sc-elevated border border-sc-border rounded-xl shadow-lg z-50 py-1 max-h-80 overflow-y-auto chat-thread-scroll">
            <div className="text-xs text-sc-dim uppercase tracking-wide px-3 py-1 mb-1">Assistants</div>
            {assistants.map((a) => (
              <button key={a.slug} onClick={() => { onSelect(a.slug); setOpen(false) }} className="w-full text-left px-3 py-2 hover:bg-sc-surface transition-colors flex items-center gap-2 justify-between">
                <div className="flex items-center gap-2 min-w-0">
                  <AssistantAvatar url={a.avatar_url} name={a.name} size={20} />
                  <span className="text-sm text-sc-text truncate">{a.name}{a.is_default ? " ✦" : ""}</span>
                  {a.favorite && <Star size={11} className="text-yellow-400 fill-yellow-400 shrink-0" />}
                </div>
                {a.slug === active && <Check size={14} className="text-sc-accent shrink-0" />}
              </button>
            ))}
            <div className="border-t border-sc-border mt-1 pt-1"><a href="/assistants" className="block px-3 py-1.5 text-sm text-sc-accent hover:underline">Manage assistants →</a></div>
          </div>
        </>
      )}
    </div>
  )
}

// ===== Agent Launcher =====
//
// Agents are autonomous runs (think/act/observe loops over a goal),
// not chat personas - selecting one and then sending a regular chat
// message would be the wrong mental model. The button is therefore a
// LAUNCHER, not a selector: click → popover with the agent roster
// (search + scroll, mirroring <McpButton>) → click an agent →
// POST /v1/agents/:slug/runs with the current input as the goal →
// navigate to /agents/:runId so the user watches the run live.
//
// Behavior:
//   - empty input ⇒ button shows a hint, agent rows are clickable
//                    but show "type a goal first" toast
//   - non-empty input ⇒ click on an agent fires the run, clears
//                    the composer draft (matches doSend behavior)
//                    and navigates
//   - badge counter on the icon = number of currently-running
//                    agent runs (read from /v1/agent-runs/active)

interface AgentSummary {
  id: string
  slug: string
  name: string
  description: string | null
  enabled: boolean
}

interface ActiveAgentRun {
  id: string
  agent_slug: string
  agent_name: string
  status: string
}

function AgentButton({ input, onLaunched }: { input: string; onLaunched: () => void }) {
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const [hint, setHint] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState<string | null>(null) // slug of currently-launching agent

  const { data: agentsData } = useQuery({
    queryKey: ["agents-chat"],
    queryFn: () => apiFetch<{ agents: AgentSummary[] }>("/v1/agents"),
    enabled: open, // lazy-load - don't hit the route until the popover is opened
  })
  const agents = (agentsData?.agents ?? []).filter((a) => a.enabled)

  // Active-runs count powers the badge. Polled every 5s while open;
  // dropped to 30s when closed so the badge still updates without
  // hammering the route.
  const { data: activeData } = useQuery({
    queryKey: ["agent-runs-active"],
    queryFn: () => apiFetch<{ runs: ActiveAgentRun[] }>("/v1/agent-runs/active"),
    refetchInterval: open ? 5_000 : 30_000,
  })
  const activeCount = activeData?.runs.length ?? 0

  const filtered = search.trim()
    ? agents.filter((a) => a.name.toLowerCase().includes(search.toLowerCase()) || (a.description ?? "").toLowerCase().includes(search.toLowerCase()))
    : agents

  const launch = async (agent: AgentSummary) => {
    const goal = input.trim()
    if (!goal) {
      setHint("Type a goal in the composer first, then click an agent.")
      return
    }
    if (submitting !== null) return
    setSubmitting(agent.slug)
    setHint(null)
    try {
      const result = await apiFetch<{ run_id: string; agent_name: string }>(
        `/v1/agents/${agent.slug}/runs`,
        { method: "POST", body: JSON.stringify({ goal }) },
      )
      onLaunched()
      setOpen(false)
      setSearch("")
      navigate(`/agents/${result.run_id}`)
    } catch (err) {
      setHint(err instanceof Error ? err.message : "Failed to launch agent")
      setSubmitting(null)
    }
  }

  return (
    <div className="relative">
      <button
        onClick={() => setOpen(!open)}
        className="p-1.5 text-sc-muted hover:text-sc-text transition-colors relative"
        title="Run an agent on the current prompt"
      >
        <Bot size={18} />
        {activeCount > 0 && (
          <span className="absolute -top-0.5 -right-0.5 w-3 h-3 bg-sc-completion rounded-full text-[8px] text-sc-bg flex items-center justify-center font-bold" title={`${activeCount} agent run${activeCount === 1 ? "" : "s"} active`}>
            {activeCount}
          </span>
        )}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => { setOpen(false); setSearch(""); setHint(null) }} />
          <div className="absolute bottom-full left-0 mb-2 w-72 bg-sc-elevated border border-sc-border rounded-xl shadow-lg z-50 py-2">
            <div className="text-xs text-sc-dim uppercase tracking-wide px-3 py-1">Launch agent run</div>
            <div className="px-3 pb-1 text-[10px] text-sc-dim leading-relaxed">
              The current composer text is used as the goal. The agent runs autonomously; you'll be navigated to its run page.
            </div>
            <div className="px-2 pt-1 pb-1">
              <div className="relative">
                <Search size={12} className="absolute left-2 top-2 text-sc-dim" />
                <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search agents..." className="w-full bg-sc-surface border border-sc-border rounded px-2 py-1.5 pl-6 text-xs text-sc-text" autoFocus />
              </div>
            </div>
            <div className="max-h-56 overflow-y-auto">
              {filtered.map((a) => {
                const isLaunching = submitting === a.slug
                return (
                  <button
                    key={a.id}
                    onClick={() => launch(a)}
                    disabled={submitting !== null}
                    className="w-full text-left px-3 py-1.5 flex items-start gap-2 text-sm hover:bg-sc-surface transition-colors disabled:opacity-50"
                  >
                    <Bot size={12} className="mt-0.5 text-sc-accent shrink-0" />
                    <div className="flex-1 min-w-0">
                      <div className="text-sc-text truncate flex items-center gap-1.5">
                        {a.name}
                        {isLaunching && <Loader2 size={10} className="animate-spin text-sc-accent" />}
                      </div>
                      {a.description && <div className="text-[10px] text-sc-dim truncate">{a.description}</div>}
                    </div>
                  </button>
                )
              })}
              {filtered.length === 0 && agents.length > 0 && <div className="px-3 py-2 text-xs text-sc-dim">No agents match "{search}"</div>}
              {agents.length === 0 && <div className="px-3 py-2 text-xs text-sc-dim">No agents enabled</div>}
            </div>
            {hint && (
              <div className="mx-2 my-1 px-2 py-1 rounded text-[11px] bg-yellow-500/10 border border-yellow-500/30 text-yellow-300">{hint}</div>
            )}
            <div className="border-t border-sc-border mt-1 pt-1">
              <a href="/agents" className="block px-3 py-1.5 text-sm text-sc-accent hover:underline">Manage agents →</a>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

// ===== Feedback Dialog =====

function FeedbackDialog({ messageId, rating, modelUsed, assistantSlug, onClose }: {
  messageId: string; rating: "up" | "down"; modelUsed?: string | null; assistantSlug?: string | null; onClose: () => void
}) {
  const [note, setNote] = useState("")
  const [submitted, setSubmitted] = useState(false)
  const handleSubmit = async () => {
    await submitFeedback(messageId, rating, { note: note.trim() || undefined, model_used: modelUsed ?? undefined, assistant_slug: assistantSlug ?? undefined }).catch(() => {})
    setSubmitted(true)
    setTimeout(onClose, 800)
  }
  return (
    <div className="mt-2 p-3 rounded-lg bg-sc-surface border border-sc-border animate-[fadeSlideIn_200ms_ease-out]">
      {submitted ? (
        <div className="text-sm text-sc-completion">Thanks for your feedback!</div>
      ) : (
        <>
          <div className="text-xs text-sc-muted mb-2">{rating === "up" ? "👍 What was good?" : "👎 What could be improved?"}</div>
          <textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional note..." rows={2} className="w-full bg-sc-bg border border-sc-border rounded-lg px-3 py-2 text-sm text-sc-text placeholder:text-sc-dim focus:outline-none resize-none" />
          <div className="flex justify-end gap-2 mt-2">
            <button onClick={onClose} className="px-3 py-1 text-xs text-sc-muted hover:text-sc-text">Skip</button>
            <button onClick={handleSubmit} className="px-3 py-1 text-xs bg-sc-accent text-white rounded-lg hover:brightness-110">{note.trim() ? "Submit" : "Submit without note"}</button>
          </div>
        </>
      )}
    </div>
  )
}

// ===== Message Components =====

function UserBubble({ content, onEdit, flow, privacyTier, ephemeral, messageId, voiceSettings, attachments }: { content: string; onEdit: () => void; flow?: FlowMeta | null; privacyTier?: "local" | "cloud"; ephemeral?: boolean; messageId?: string; voiceSettings?: VoiceSettings; attachments?: ChatMessage["attachments"] }) {
  // When Flow refined this message, allow toggling between the refined
  // (default - what the model received) and the original.
  const canToggle = !!(flow && flow.refined && flow.original_prompt && flow.original_prompt !== content)
  const [showOriginal, setShowOriginal] = useState(false)
  const visible = canToggle && showOriginal ? flow!.original_prompt : content
  // privacy_tier='local' is the DB value for "Private" (UI label).
  const isPrivate = privacyTier === "local"

  let chipLabel: string
  if (flow?.refined) chipLabel = "Flow"
  else if (flow?.skipped) chipLabel = `Flow skipped: ${flow.skip_reason ?? "short prompt"}`
  else if (flow?.fallback) chipLabel = `Flow fell back: ${flow.fallback_reason ?? "rewrite failed"}`
  else chipLabel = "Flow"

  return (
    <div className="mb-6 group">
      {(flow || isPrivate || ephemeral) && (
        <div className="flex justify-end mb-1.5">
          <div className="flex items-center gap-2 text-[10px]">
            {canToggle && (
              <div className="flex items-center bg-sc-elevated border border-sc-border rounded-full p-0.5">
                <button onClick={() => setShowOriginal(false)}
                  className={`px-2 py-0.5 rounded-full transition-colors ${!showOriginal ? "bg-sc-accent/20 text-sc-accent" : "text-sc-dim hover:text-sc-muted"}`}>
                  Refined
                </button>
                <button onClick={() => setShowOriginal(true)}
                  className={`px-2 py-0.5 rounded-full transition-colors ${showOriginal ? "bg-sc-border-strong text-sc-text-bright" : "text-sc-dim hover:text-sc-muted"}`}>
                  Original
                </button>
              </div>
            )}
            {flow && (
              <span className="flex items-center gap-1 text-sc-dim">
                <Zap size={10} className="text-sc-accent fill-blue-400" />
                <span>{chipLabel}</span>
              </span>
            )}
            {isPrivate && (
              <span className="flex items-center gap-1 text-emerald-400" title="Routed to local workstation only - no cloud LLMs">
                <Lock size={10} className="fill-emerald-400/40" />
                <span>Private</span>
              </span>
            )}
            {ephemeral && (
              <span className="flex items-center gap-1 text-amber-400" title="Side question - not saved to this conversation">
                <span className="font-mono">btw</span>
              </span>
            )}
          </div>
        </div>
      )}
      <div className="flex justify-end">
        <div className={`rounded-2xl px-4 py-3 max-w-[85%] animate-[fadeSlideIn_200ms_ease-out] relative ${isPrivate ? "bg-emerald-950/40 border border-emerald-500/40" : ephemeral ? "bg-amber-950/30 border border-amber-500/30" : "bg-sc-bubble-user"}`}>
          {canToggle && showOriginal && (
            <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-1">Original (not sent)</div>
          )}
          {attachments && attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 mb-2">
              {attachments.map((a) => <MessageAttachmentBubble key={a.id} file={a} />)}
            </div>
          )}
          {visible && (
            <div className="text-sc-text text-base leading-relaxed whitespace-pre-wrap">{visible}</div>
          )}
          {flow?.missing_or_uncertain && flow.missing_or_uncertain.length > 0 && !showOriginal && (
            <div className="mt-2 pt-2 border-t border-sc-border text-[10px] text-sc-dim">
              Uncertain: {flow.missing_or_uncertain.join(", ")}
            </div>
          )}
          <button onClick={onEdit} className="absolute -left-8 top-2 p-1 rounded-lg text-sc-muted hover:text-sc-text hover:bg-sc-elevated opacity-0 group-hover:opacity-100 transition-all" title="Edit message"><Pencil size={14} /></button>
        </div>
      </div>
      {voiceSettings?.enable_readback && messageId && (
        <div className="flex justify-end mt-1 opacity-0 group-hover:opacity-100 transition-opacity">
          <SpeakerButton speakerId={`user-${messageId}`} text={visible} settings={voiceSettings} small />
        </div>
      )}
    </div>
  )
}

// ===== Prompt Wizard for Chat =====

interface WizardMessage { role: "user" | "assistant"; text: string; suggestions?: string[]; confidence?: number; finalPrompt?: string; summary?: string }
interface ChatCraftResponse { ready: boolean; confidence: number; question?: string; suggestions?: string[]; prompt?: string; summary?: string }

function ChatPromptWizard({ initialDraft, onClose, onUsePrompt, activeModel }: { initialDraft: string; onClose: () => void; onUsePrompt: (text: string) => void; activeModel: string }) {
  const [input, setInput] = useState("")
  const [messages, setMessages] = useState<WizardMessage[]>([
    {
      role: "assistant",
      text: initialDraft.trim()
        ? `I'll help refine this: "${initialDraft.trim()}". A few questions to make it specific…`
        : "What do you want to ask the assistant? I'll help you turn it into a clear, specific prompt.",
      confidence: 0,
    },
  ])
  const [apiContext, setApiContext] = useState<Array<{ role: string; content: string }>>([])
  const seededRef = useRef(false)

  const craft = useMutation({
    mutationFn: (desc: string) => apiFetch<ChatCraftResponse>("/v1/chat/craft-prompt", {
      method: "POST",
      body: JSON.stringify({
        description: desc,
        context: apiContext,
        ...(activeModel && activeModel !== "auto" ? { model: activeModel } : {}),
      }),
    }),
    onSuccess: (data, userText) => {
      const assistantMsg: WizardMessage = {
        role: "assistant",
        text: data.question ?? "",
        confidence: data.confidence ?? 0,
        suggestions: data.suggestions,
        finalPrompt: data.ready ? data.prompt : undefined,
        summary: data.ready ? data.summary : undefined,
      }
      if (data.ready && data.prompt) {
        assistantMsg.text = `Got it. ${data.confidence}% confident - here's your polished prompt:`
      }
      setMessages((prev) => [...prev, { role: "user", text: userText }, assistantMsg])
      setApiContext((prev) => [...prev, { role: "user", content: userText }, { role: "assistant", content: JSON.stringify(data) }])
      setInput("")
    },
  })

  // Auto-seed with the user's initial draft so they don't have to retype it
  useEffect(() => {
    if (!seededRef.current && initialDraft.trim()) {
      seededRef.current = true
      craft.mutate(initialDraft.trim())
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const sendMessage = (text: string) => { if (text.trim() && !craft.isPending) craft.mutate(text.trim()) }

  return (
    <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-bg border border-sc-border rounded-2xl w-full max-w-2xl h-[80vh] flex flex-col shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-sc-border">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-sc-accent to-purple-600 flex items-center justify-center"><Wand2 size={16} className="text-white" /></div>
            <div><h2 className="text-base font-semibold text-white">Improve Prompt</h2><p className="text-[11px] text-sc-dim">Refine your message before sending</p></div>
          </div>
          <button onClick={onClose} className="text-sc-dim hover:text-white text-lg">&times;</button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {messages.map((msg, i) => (
            <div key={i}>
              {msg.role === "user" ? (
                <div className="flex justify-end"><div className="bg-sc-elevated rounded-2xl rounded-br-sm px-4 py-3 max-w-[80%]"><p className="text-sm text-sc-text-bright">{msg.text}</p></div></div>
              ) : (
                <div className="space-y-3">
                  <div className="max-w-[85%]">
                    <p className="text-sm text-sc-text-secondary leading-relaxed">{msg.text}</p>
                    {msg.confidence !== undefined && msg.confidence > 0 && !msg.finalPrompt && (
                      <div className="flex items-center gap-2 mt-2">
                        <div className="h-1.5 flex-1 bg-sc-elevated rounded-full overflow-hidden max-w-32">
                          <div className="h-full rounded-full transition-all duration-500" style={{ width: `${msg.confidence}%`, background: msg.confidence >= 80 ? "#4ade80" : msg.confidence >= 50 ? "#facc15" : "#a1a1aa" }} />
                        </div>
                        <span className="text-[10px] text-sc-dim">{msg.confidence}% ready</span>
                      </div>
                    )}
                  </div>
                  {msg.suggestions && msg.suggestions.length > 0 && i === messages.length - 1 && (
                    <div className="space-y-2 max-w-[85%]">
                      {msg.suggestions.map((s, j) => (
                        <button key={j} onClick={() => sendMessage(s)} className="w-full text-left px-4 py-3 rounded-xl bg-sc-surface border border-sc-border-strong hover:border-sc-accent-hover/50 hover:bg-sc-elevated transition-all group flex items-center gap-3">
                          <span className="w-6 h-6 rounded-full border-2 border-sc-meta group-hover:border-sc-accent-hover flex items-center justify-center shrink-0 text-xs text-sc-dim group-hover:text-sc-accent-hover font-medium transition-colors">{String.fromCharCode(65 + j)}</span>
                          <span className="text-sm text-sc-text-secondary group-hover:text-white transition-colors">{s}</span>
                        </button>
                      ))}
                      <div className="flex items-center gap-2 pt-1"><div className="h-px flex-1 bg-sc-elevated" /><span className="text-[10px] text-sc-meta uppercase">or type your own answer below</span><div className="h-px flex-1 bg-sc-elevated" /></div>
                    </div>
                  )}
                  {msg.finalPrompt && (
                    <div className="p-4 bg-sc-accent/5 border border-sc-accent/20 rounded-xl max-w-[90%]">
                      <div className="flex items-center gap-2 mb-2"><Check size={16} className="text-sc-accent" /><span className="text-sm font-medium text-sc-accent">Polished prompt ready</span></div>
                      {msg.summary && <p className="text-xs text-sc-muted mb-3">{msg.summary}</p>}
                      <div className="text-sm text-sc-text-bright bg-sc-surface rounded-lg p-3 whitespace-pre-wrap leading-relaxed mb-3">{msg.finalPrompt}</div>
                      <div className="flex gap-2">
                        <button onClick={() => { onUsePrompt(msg.finalPrompt!); onClose() }}
                          className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm bg-sc-accent text-white hover:bg-sc-accent-hover font-medium">
                          <Send size={14} /> Use this prompt
                        </button>
                        <button onClick={() => navigator.clipboard.writeText(msg.finalPrompt!).catch(() => {})}
                          className="px-4 py-2.5 rounded-xl text-sm bg-sc-elevated text-sc-text-secondary hover:bg-sc-border-strong">
                          <Copy size={14} />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
          {craft.isPending && <div className="flex items-center gap-2 text-sm text-sc-dim"><Loader2 size={14} className="animate-spin" /> Thinking...</div>}
          <div ref={(el) => { if (el) el.scrollIntoView({ behavior: "smooth" }) }} />
        </div>
        <div className="px-5 py-4 border-t border-sc-border">
          <div className="flex gap-3 items-end">
            <textarea value={input} onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMessage(input) } }}
              placeholder={messages.length <= 1 ? "Describe what you want to ask…" : "Answer or add details…"} rows={2}
              className="flex-1 bg-sc-surface border border-sc-border-strong rounded-xl px-4 py-3 text-sm text-sc-text-bright resize-none focus:outline-none focus:border-sc-meta" autoFocus />
            <button onClick={() => sendMessage(input)} disabled={!input.trim() || craft.isPending}
              className="p-3 rounded-xl bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-30 shrink-0">
              {craft.isPending ? <Loader2 size={18} className="animate-spin" /> : <Send size={18} />}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function AssistantBlock({ message, onRetry, onFeedback, onBranch, onReflect, canReflect, reflecting, activeModel, voiceSettings }: {
  message: ChatMessage; onRetry: () => void; onFeedback: (rating: "up" | "down") => void; onBranch: () => void;
  onReflect: () => void; canReflect: boolean; reflecting: boolean;
  /** The model currently selected in the composer ("auto" or a registry
   *  name). Threaded into the TL;DR request so the summary uses the
   *  same model the user picked, not a hardcoded haiku default. */
  activeModel: string;
  voiceSettings?: VoiceSettings;
}) {
  const handleCopy = useCallback(() => { navigator.clipboard.writeText(message.content).catch(() => {}) }, [message.content])
  const [feedbackOpen, setFeedbackOpen] = useState<"up" | "down" | null>(null)
  const { data: assistantsData } = useQuery({ queryKey: ["assistants"], queryFn: () => apiFetch<{ assistants: AssistantInfo[] }>("/v1/assistants") })
  const assistantMeta = assistantsData?.assistants.find((a) => a.slug === message.assistant_slug)

  // TL;DR cache + toggle. First click fetches; subsequent clicks toggle the
  // visibility - no re-fetch unless the underlying message changes.
  const [tldr, setTldr] = useState<string | null>(null)
  const [tldrOpen, setTldrOpen] = useState(false)
  const [tldrLoading, setTldrLoading] = useState(false)
  const [tldrError, setTldrError] = useState<string | null>(null)
  const handleTldr = async () => {
    if (tldrLoading) return
    if (tldr) { setTldrOpen((v) => !v); return }
    setTldrLoading(true); setTldrError(null)
    try {
      const r = await apiFetch<{ tldr: string }>("/v1/chat/tldr", {
        method: "POST",
        body: JSON.stringify({
          content: message.content,
          ...(activeModel && activeModel !== "auto" ? { model: activeModel } : {}),
        }),
      })
      setTldr(r.tldr); setTldrOpen(true)
    } catch (err) {
      setTldrError(err instanceof Error ? err.message : "Failed")
    } finally {
      setTldrLoading(false)
    }
  }

  const handleFeedback = (rating: "up" | "down") => {
    setFeedbackOpen(rating)
    onFeedback(rating)
  }

  return (
    <div className={`mb-6 group animate-[fadeSlideIn_200ms_ease-out] ${message.ephemeral ? "border-l-2 border-amber-500/40 pl-3" : ""}`}>
      {message.ephemeral && (
        <div className="flex items-center gap-1.5 mb-1.5 text-[10px] text-amber-400" title="Side question - not saved to this conversation">
          <span className="font-mono">btw</span>
          <span className="text-sc-dim">- ephemeral, not saved</span>
        </div>
      )}
      {message.assistant_slug && (
        <div className="flex items-center gap-2 mb-1.5 pl-1">
          <AssistantAvatar url={assistantMeta?.avatar_url} name={assistantMeta?.name ?? message.assistant_slug} size={20} />
          <span className="text-xs text-sc-dim">{assistantMeta?.name ?? message.assistant_slug}</span>
        </div>
      )}
      {tldrOpen && tldr && (
        <div className="mb-3 px-3 py-2 rounded-lg bg-sc-accent/10 border border-sc-accent/30 text-sm text-sc-text">
          <div className="flex items-center justify-between gap-2 mb-1">
            <span className="text-[10px] uppercase tracking-wide text-sc-accent">TL;DR</span>
            <button onClick={() => setTldrOpen(false)} className="text-sc-dim hover:text-sc-text" title="Hide TL;DR"><X size={12} /></button>
          </div>
          <div className="leading-snug">{tldr}</div>
        </div>
      )}
      <div className="text-sc-text text-base leading-relaxed"><MarkdownContent content={message.content} /></div>
      {tldrError && (
        <div className="mt-2 px-2 py-1 rounded text-xs text-sc-error bg-sc-error/10 border border-sc-error/30">{tldrError}</div>
      )}
      <div className="flex items-center gap-1 mt-2 opacity-0 group-hover:opacity-100 transition-opacity">
        <button onClick={handleCopy} className="p-1.5 rounded-lg hover:bg-sc-elevated text-sc-muted hover:text-sc-text transition-colors" title="Copy"><Copy size={14} /></button>
        {voiceSettings?.enable_readback && (
          <SpeakerButton speakerId={`assistant-${message.id}`} text={message.content} settings={voiceSettings} />
        )}
        <button
          onClick={handleTldr}
          disabled={tldrLoading}
          className={`flex items-center gap-1 px-2 py-1 rounded-lg hover:bg-sc-elevated transition-colors text-xs disabled:opacity-50 ${tldrOpen && tldr ? "text-sc-accent" : "text-sc-muted hover:text-sc-text"}`}
          title={tldr ? (tldrOpen ? "Hide TL;DR" : "Show TL;DR") : "Generate TL;DR"}
        >
          {tldrLoading ? <Loader2 size={12} className="animate-spin" /> : <FileText size={12} />}
          <span className="font-medium">TL;DR</span>
        </button>
        <button
          onClick={onReflect}
          disabled={!canReflect || reflecting}
          className="flex items-center gap-1 px-2 py-1 rounded-lg hover:bg-sc-elevated transition-colors text-xs disabled:opacity-50 text-sc-muted hover:text-sc-text"
          title={canReflect ? "Self-grade and rewrite this response" : "No preceding user message to reflect on"}
        >
          {reflecting ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
          <span className="font-medium">Reflect</span>
        </button>
        <button onClick={onRetry} className="p-1.5 rounded-lg hover:bg-sc-elevated text-sc-muted hover:text-sc-text transition-colors" title="Retry"><RotateCcw size={14} /></button>
        <button onClick={onBranch} className="p-1.5 rounded-lg hover:bg-sc-elevated text-sc-muted hover:text-sc-text transition-colors" title="Branch from here"><GitBranch size={14} /></button>
        <button onClick={() => handleFeedback("up")} className={`p-1.5 rounded-lg hover:bg-sc-elevated transition-colors ${message.feedback === "up" ? "text-sc-completion" : "text-sc-muted hover:text-sc-text"}`} title="Good response"><ThumbsUp size={14} /></button>
        <button onClick={() => handleFeedback("down")} className={`p-1.5 rounded-lg hover:bg-sc-elevated transition-colors ${message.feedback === "down" ? "text-sc-error" : "text-sc-muted hover:text-sc-text"}`} title="Bad response"><ThumbsDown size={14} /></button>
        {message.model_used && <span className="ml-2 text-xs text-sc-meta">{message.model_used}</span>}
      </div>
      {feedbackOpen && (
        <FeedbackDialog messageId={message.id} rating={feedbackOpen} modelUsed={message.model_used} assistantSlug={message.assistant_slug} onClose={() => setFeedbackOpen(null)} />
      )}
    </div>
  )
}

function ThinkingDots() {
  return (
    <div className="mb-6"><div className="flex items-center gap-2 text-sc-muted text-sm">
      <div className="flex gap-1">
        <span className="w-1.5 h-1.5 bg-sc-accent rounded-full animate-pulse" />
        <span className="w-1.5 h-1.5 bg-sc-accent rounded-full animate-pulse [animation-delay:150ms]" />
        <span className="w-1.5 h-1.5 bg-sc-accent rounded-full animate-pulse [animation-delay:300ms]" />
      </div>
      <span>Thinking…</span>
    </div></div>
  )
}

function EmptyState() {
  const greeting = getGreeting()
  // Top-aligned on mobile (a centered greeting leaves a huge gap on tall
  // phones); vertically centered on desktop.
  return (
    <div className="flex-1 flex justify-center items-start pt-16 md:items-center md:pt-0"><div className="text-center max-w-md">
      {/* Animated accent gradient with a film-grain overlay. The gradient
          is built from the live --color-sc-accent ramp (so it mirrors the
          system appearance), slowly flows, and the ::after grain layer -
          clipped to the same glyphs via data-text - flickers over it. */}
      <h2 className="sc-greeting text-4xl font-bold mb-3" data-text={greeting}>{greeting}</h2>
      <p className="text-sc-muted text-base">What can I help you with today?</p>
      {/* Starter prompts - fill the composer so a blank chat isn't a dead end.
          System icons, not emoji (house style). */}
      <div className="mt-5 grid grid-cols-2 gap-2">
        {([
          [PenLine, "Draft an email", "Help me write a professional email. Context: "],
          [LinkIcon2, "Summarize a link", "Summarize this page for me: "],
          [CalendarDays, "Plan my day", "Help me plan my day. My top priorities today are: "],
          [Lightbulb, "Brainstorm ideas", "Brainstorm ideas for "],
        ] as Array<[React.ComponentType<{ size?: number | string; className?: string }>, string, string]>).map(([Icon, label, prefill]) => (
          <button key={label} onClick={() => window.dispatchEvent(new CustomEvent("chat-starter", { detail: prefill }))}
            className="text-left text-xs text-sc-text px-3 py-2.5 rounded-xl border border-sc-border bg-sc-surface hover:border-sc-accent-hover/50 hover:bg-sc-elevated transition-colors inline-flex items-center gap-2">
            <Icon size={13} className="text-sc-accent shrink-0" /> {label}
          </button>
        ))}
      </div>
    </div></div>
  )
}

function ScrollToBottom({ scrollRef }: { scrollRef: React.RefObject<HTMLDivElement | null> }) {
  const [visible, setVisible] = useState(false)
  useEffect(() => { const el = scrollRef.current; if (!el) return; const onScroll = () => setVisible(el.scrollHeight - el.scrollTop - el.clientHeight > 100); el.addEventListener("scroll", onScroll); return () => el.removeEventListener("scroll", onScroll) }, [scrollRef])
  if (!visible) return null
  return <button onClick={() => scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" })} className="absolute bottom-28 left-1/2 -translate-x-1/2 p-2 rounded-full bg-sc-elevated border border-sc-border text-sc-muted hover:text-sc-text shadow-lg transition-all"><ArrowDown size={16} /></button>
}

// ===== Slash Commands =====

interface SlashCmd { cmd: string; desc: string; category?: string }

// ===== /insights report types + renderer =====
//
// Mirrors the server-side InsightsReport from services/api/src/routes/insights.ts.
// Kept as a flat interface (not imported across the API boundary) because the
// dashboard treats the response as an opaque structured payload.

interface InsightsReport {
  days: number
  window_start: string
  generated_at: string
  query_latency_ms: Record<string, number>
  cost_summary: {
    total_cost_usd: number
    total_calls: number
    by_provider: Array<{ provider: string; cost_usd: number; call_count: number; is_free_tier: boolean }>
    by_model: Array<{ model_name: string; provider: string | null; cost_usd: number; call_count: number; input_tokens: number; output_tokens: number }>
  }
  token_usage: {
    input_tokens: number
    output_tokens: number
    ratio_output_over_input: number | null
  }
  top_conversations_by_cost: Array<{ conversation_id: string; title: string | null; cost_usd: number; message_count: number; first_activity: string; last_activity: string }>
  top_conversations_by_activity: Array<{ conversation_id: string; title: string | null; message_count: number; last_activity: string }>
  cost_by_day: Array<{ date: string; cost_usd: number; call_count: number }>
  notes: string[]
  deferred_sections: string[]
  perf_warning?: string
}

function fmtMoney(n: number): string {
  if (n === 0) return "$0.00"
  if (n < 0.01) return `$${n.toFixed(6)}`
  return `$${n.toFixed(2)}`
}

function fmtInt(n: number): string {
  return n.toLocaleString("en-US")
}

function renderInsightsMarkdown(r: InsightsReport): string {
  const lines: string[] = []
  lines.push(`### Insights - last ${r.days} day${r.days === 1 ? "" : "s"}`)
  lines.push("")

  // Cost summary
  lines.push("**Cost summary**")
  lines.push(`- Total: ${fmtMoney(r.cost_summary.total_cost_usd)} across ${fmtInt(r.cost_summary.total_calls)} model calls`)
  if (r.cost_summary.by_provider.length === 0) {
    lines.push("- (no data)")
  } else {
    lines.push("- By provider:")
    for (const p of r.cost_summary.by_provider) {
      const free = p.is_free_tier && p.cost_usd === 0 ? " *(free tier)*" : ""
      lines.push(`  - ${p.provider}: ${fmtMoney(p.cost_usd)} · ${fmtInt(p.call_count)} call${p.call_count === 1 ? "" : "s"}${free}`)
    }
  }
  if (r.cost_summary.by_model.length > 0) {
    lines.push("- By model (top 20):")
    for (const m of r.cost_summary.by_model) {
      lines.push(`  - \`${m.model_name}\`: ${fmtMoney(m.cost_usd)} · ${fmtInt(m.call_count)} call${m.call_count === 1 ? "" : "s"}`)
    }
  }
  lines.push("")

  // Token usage
  lines.push("**Token usage**")
  lines.push(`- Input: ${fmtInt(r.token_usage.input_tokens)} · Output: ${fmtInt(r.token_usage.output_tokens)}`)
  if (r.token_usage.ratio_output_over_input !== null) {
    lines.push(`- Output/input ratio: ${r.token_usage.ratio_output_over_input}`)
  }
  lines.push("")

  // Top conversations by cost
  lines.push("**Top conversations by cost**")
  if (r.top_conversations_by_cost.length === 0) {
    lines.push("- (no data)")
  } else {
    for (const c of r.top_conversations_by_cost) {
      const title = c.title || `(untitled · ${c.conversation_id.slice(0, 8)})`
      lines.push(`- ${fmtMoney(c.cost_usd)} · ${fmtInt(c.message_count)} msg · ${title}`)
    }
  }
  lines.push("")

  // Top conversations by activity
  lines.push("**Top conversations by activity**")
  if (r.top_conversations_by_activity.length === 0) {
    lines.push("- (no data)")
  } else {
    for (const c of r.top_conversations_by_activity) {
      const title = c.title || `(untitled · ${c.conversation_id.slice(0, 8)})`
      lines.push(`- ${fmtInt(c.message_count)} msg · ${title}`)
    }
  }
  lines.push("")

  // Cost by day
  lines.push("**Cost by day**")
  if (r.cost_by_day.length === 0) {
    lines.push("- (no data)")
  } else {
    for (const d of r.cost_by_day) {
      lines.push(`- ${d.date}: ${fmtMoney(d.cost_usd)} (${fmtInt(d.call_count)} call${d.call_count === 1 ? "" : "s"})`)
    }
  }
  lines.push("")

  if (r.notes.length > 0) {
    lines.push("**Notes**")
    for (const note of r.notes) {
      lines.push(`- ${note}`)
    }
    lines.push("")
  }

  if (r.deferred_sections.length > 0) {
    lines.push("---")
    lines.push("_Sections wired once event logging is structured: " + r.deferred_sections.join(", ") + "._")
  }
  if (r.perf_warning) {
    lines.push(`_Perf: ${r.perf_warning}_`)
  }

  return lines.join("\n")
}

const SYSTEM_COMMANDS: SlashCmd[] = [
  { cmd: "/help", desc: "Show available commands", category: "system" },
  { cmd: "/clear", desc: "Clear conversation", category: "system" },
  { cmd: "/new", desc: "Start a new conversation", category: "system" },
  { cmd: "/model", desc: "Switch model (e.g. /model claude-opus)", category: "system" },
  { cmd: "/assistant", desc: "Switch assistant", category: "system" },
  { cmd: "/project", desc: "Switch project context", category: "system" },
  { cmd: "/status", desc: "Show system health", category: "system" },
  { cmd: "/schedule", desc: "List scheduled tasks", category: "system" },
  { cmd: "/report", desc: "Show latest weekly report", category: "system" },
  { cmd: "/history", desc: "Recent task history", category: "system" },
  { cmd: "/cost", desc: "Today's spend summary", category: "system" },
  { cmd: "/btw", desc: "Side question - uses context, not persisted (e.g. /btw what time is it)", category: "system" },
  { cmd: "/insights", desc: "Activity & cost summary (default 7 days, e.g. /insights 30)", category: "system" },
]

// @-mention commands: route a message to a different engine. Deep Research
// runs the full multi-agent research pipeline from within chat.
const MENTION_COMMANDS: SlashCmd[] = [
  { cmd: "@deep-research", desc: "Run a full deep-research report on your question" },
]

function SlashMenu({ filter, onSelect, visible, skills }: {
  filter: string; onSelect: (cmd: string) => void; visible: boolean; skills: SlashCmd[]
}) {
  const allCommands = [...SYSTEM_COMMANDS, ...skills]
  const filtered = allCommands.filter((c) => c.cmd.startsWith(filter.toLowerCase()))
  if (!visible || filtered.length === 0) return null

  const systemFiltered = filtered.filter((c) => c.category === "system")
  const skillFiltered = filtered.filter((c) => c.category === "skill")

  return (
    <div className="absolute bottom-full left-0 mb-2 w-96 bg-sc-elevated border border-sc-border rounded-xl shadow-lg z-50 py-1 max-h-[60vh] flex flex-col animate-[fadeSlideIn_150ms_ease-out]">
      <div className="px-3 py-1.5 border-b border-sc-border flex items-center justify-between shrink-0">
        <span className="text-xs text-sc-dim">{filtered.length} command{filtered.length === 1 ? "" : "s"}</span>
        <span className="text-[10px] text-sc-dim">Esc to close</span>
      </div>
      <div className="flex-1 overflow-y-auto chat-thread-scroll py-1">
        {systemFiltered.length > 0 && (
          <>
            <div className="text-xs text-sc-dim uppercase tracking-wide px-3 py-1 sticky top-0 bg-sc-elevated z-10">Commands ({systemFiltered.length})</div>
            {systemFiltered.map((c) => (
              <button key={c.cmd} onClick={() => onSelect(c.cmd)} className="w-full text-left px-3 py-1.5 hover:bg-sc-surface transition-colors flex items-center justify-between gap-2">
                <span className="text-sm font-mono text-sc-accent shrink-0">{c.cmd}</span>
                <span className="text-xs text-sc-dim truncate">{c.desc}</span>
              </button>
            ))}
          </>
        )}
        {skillFiltered.length > 0 && (
          <>
            <div className="text-xs text-sc-dim uppercase tracking-wide px-3 py-1 mt-1 border-t border-sc-border sticky top-0 bg-sc-elevated z-10">Skills ({skillFiltered.length})</div>
            {skillFiltered.map((c) => (
              <button key={c.cmd} onClick={() => onSelect(c.cmd)} className="w-full text-left px-3 py-1.5 hover:bg-sc-surface transition-colors flex items-center justify-between gap-2">
                <span className="text-sm font-mono text-sc-completion shrink-0">{c.cmd}</span>
                <span className="text-xs text-sc-dim truncate">{c.desc}</span>
              </button>
            ))}
          </>
        )}
      </div>
    </div>
  )
}

function AutoTextarea({ value, onChange, onSubmit, onSlashSelect, disabled, placeholder, skills, textareaRef }: {
  value: string; onChange: (v: string) => void; onSubmit: () => void; onSlashSelect: (cmd: string) => void; disabled: boolean; placeholder: string; skills: SlashCmd[]; textareaRef: React.RefObject<HTMLTextAreaElement | null>
}) {
  const [showSlash, setShowSlash] = useState(false)
  const [showMention, setShowMention] = useState(false)

  useEffect(() => { if (!textareaRef.current) return; textareaRef.current.style.height = "auto"; textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 240) + "px" }, [value, textareaRef])

  // Show slash menu when input starts with /
  useEffect(() => {
    setShowSlash(value.startsWith("/") && !value.includes(" "))
    // Mention menu while typing the leading @token (e.g. "@dee").
    setShowMention(value.startsWith("@") && !value.includes(" "))
  }, [value])

  const mentionMatches = MENTION_COMMANDS.filter((m) => m.cmd.startsWith(value.toLowerCase()))

  // Re-focus textarea after state changes that might cause focus loss.
  // The sending flag change, value clear, and re-renders from message
  // list updates can all steal focus from the textarea.
  useEffect(() => {
    const t = setTimeout(() => {
      if (document.activeElement?.tagName !== "TEXTAREA" &&
          document.activeElement?.tagName !== "INPUT" &&
          document.activeElement?.tagName !== "SELECT") {
        textareaRef.current?.focus({ preventScroll: true })
      }
    }, 50)
    return () => clearTimeout(t)
  }, [disabled, value, textareaRef])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      if (showSlash) {
        const allCmds = [...SYSTEM_COMMANDS, ...skills]
        const match = allCmds.find((c) => c.cmd === value.toLowerCase())
        if (match) { onSlashSelect(match.cmd); return }
      }
      if (value.trim()) onSubmit()
    }
    if (e.key === "Escape" && (showSlash || showMention)) { setShowSlash(false); setShowMention(false) }
  }

  return (
    <div className="relative">
      <SlashMenu filter={value} onSelect={(cmd) => { onSlashSelect(cmd); setShowSlash(false) }} visible={showSlash} skills={skills} />
      {showMention && mentionMatches.length > 0 && (
        <div className="absolute bottom-full left-0 mb-2 w-96 bg-sc-elevated border border-sc-border rounded-xl shadow-lg z-50 py-1">
          <div className="px-3 py-1.5 border-b border-sc-border text-[10px] text-sc-dim uppercase tracking-wide">Mentions</div>
          {mentionMatches.map((m) => (
            <button key={m.cmd} onClick={() => { onChange(`${m.cmd} `); setShowMention(false); textareaRef.current?.focus() }}
              className="w-full text-left px-3 py-1.5 hover:bg-sc-surface flex items-center justify-between gap-2">
              <span className="text-sm font-mono text-sc-accent shrink-0">{m.cmd}</span>
              <span className="text-xs text-sc-dim truncate">{m.desc}</span>
            </button>
          ))}
        </div>
      )}
      <textarea ref={textareaRef} value={value} onChange={(e) => onChange(e.target.value)} onKeyDown={handleKeyDown} placeholder={placeholder} autoFocus rows={1} className="w-full bg-transparent text-sc-text text-base placeholder:text-sc-muted focus:outline-none resize-none max-h-60 min-h-[1.5rem] leading-relaxed" />
    </div>
  )
}

// ===== Main Shell =====

// Persistent state - survives page navigation within the SPA
const draftsRef = { current: new Map<string, string>() }
let lastConvId: string | null = null

export default function ChatShell() {
  const qcRoot = useQueryClient()
  // Check URL for ?c=<conversation_id> (used by branch-to-new-tab)
  const urlConvId = (() => {
    const params = new URLSearchParams(window.location.search)
    return params.get("c") || null
  })()
  const [convId, setConvId] = useState<string | null>(urlConvId ?? lastConvId)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  // Selected folder for the center-pane folder landing view. When
  // non-null, the center renders FolderView (folder name + chat list)
  // instead of the chat thread. Clicking any chat clears this and
  // returns to the normal chat experience.
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null)
  // Mirror of the sidebar's projects query - TanStack dedupes by
  // queryKey, so this isn't a second network hit. Used by the
  // folder landing view to look up the project's metadata.
  const { data: folderProjectsData } = useQuery({
    queryKey: ["projects"],
    queryFn: () => apiFetch<{ projects: Project[] }>("/v1/projects"),
  })
  const isInFolderView = selectedFolderId !== null && convId === null

  // Canvas (chat-attached artifact panel). State follows the active
  // conversation: switching convId clears the active artifact so the
  // panel doesn't show a stale artifact from a different chat.
  const [canvasArtifactId, setCanvasArtifactId] = useState<string | null>(null)
  const [canvasOpen, setCanvasOpen] = useState(false)
  const [canvasExpanded, setCanvasExpanded] = useState(false)
  // Resizable Canvas width (px). Persisted per-browser. The Resize
  // handle drags this; the Expand button toggles between two snap
  // points (default ↔ wide). Min/max keep the chat from being
  // squashed and the panel from filling the screen.
  const CANVAS_WIDTH_MIN = 480
  const CANVAS_WIDTH_DEFAULT = 700
  const CANVAS_WIDTH_WIDE = 1100
  const CANVAS_WIDTH_KEY = "sc.canvas.width.v1"
  const [canvasWidth, setCanvasWidth] = useState<number>(() => {
    if (typeof window === "undefined") return CANVAS_WIDTH_DEFAULT
    const raw = window.localStorage.getItem(CANVAS_WIDTH_KEY)
    const n = raw ? parseInt(raw, 10) : NaN
    return Number.isFinite(n) ? n : CANVAS_WIDTH_DEFAULT
  })
  const clampCanvasWidth = useCallback((w: number) => {
    if (typeof window === "undefined") return w
    const max = Math.min(window.innerWidth - 360, 1600) // leave the chat at least 360px
    return Math.max(CANVAS_WIDTH_MIN, Math.min(max, w))
  }, [])
  const setCanvasWidthClamped = useCallback((w: number) => {
    if (w < 0) { setCanvasWidth(CANVAS_WIDTH_DEFAULT); return }
    setCanvasWidth(clampCanvasWidth(w))
  }, [clampCanvasWidth])
  useEffect(() => {
    try { window.localStorage.setItem(CANVAS_WIDTH_KEY, String(canvasWidth)) } catch { /* */ }
  }, [canvasWidth])
  // Load all (non-superseded) artifacts for this conversation. We
  // use them to (a) render inline artifact cards on assistant
  // messages and (b) auto-open the most-recent high-priority one
  // when an agent has just produced a previewable artifact.
  const { data: convArtifactsData } = useQuery({
    queryKey: ["conv-artifacts", convId],
    queryFn: () => apiFetch<{ artifacts: Artifact[] }>(`/v1/conversations/${convId}/artifacts`),
    enabled: !!convId,
    refetchInterval: 5000,
  })
  const convArtifacts: Artifact[] = convArtifactsData?.artifacts ?? []
  const artifactsByMessageId = useMemo(() => {
    const m = new Map<string, Artifact[]>()
    for (const a of convArtifacts) {
      if (!a.message_id) continue
      const list = m.get(a.message_id) ?? []
      list.push(a); m.set(a.message_id, list)
    }
    return m
  }, [convArtifacts])
  // Auto-open: first time we see a fresh auto_open_preference='auto'
  // artifact for this conversation, open the panel on it. Subsequent
  // re-fetches don't re-open if the user closed it.
  const seenAutoIds = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!convId) return
    for (const a of convArtifacts) {
      if (a.auto_open_preference === "auto" && !seenAutoIds.current.has(a.id)) {
        seenAutoIds.current.add(a.id)
        setCanvasArtifactId(a.id)
        setCanvasOpen(true)
        break
      }
    }
  }, [convArtifacts, convId])
  // Reset Canvas state on conversation switch.
  useEffect(() => {
    setCanvasArtifactId(null); setCanvasOpen(false); setCanvasExpanded(false)
    seenAutoIds.current = new Set()
  }, [convId])

  const openArtifactInCanvas = useCallback((id: string) => {
    setCanvasArtifactId(id); setCanvasOpen(true)
  }, [])

  // ── Voice ─────────────────────────────────────────────────────────
  // Settings live in localStorage (per-browser). Auto-read fires once
  // per assistant message id we haven't already spoken - re-renders
  // and refetches don't re-speak the same message. Stop all audio on
  // conversation switch + on unmount so a half-spoken message doesn't
  // bleed into the next view.
  const { settings: voiceSettings, set: setVoice } = useVoiceSettings()
  const spokenRef = useRef<Set<string>>(new Set())
  const lastInterimRef = useRef("")
  useEffect(() => {
    if (!voiceSettings.enable_readback || !voiceSettings.auto_read_replies) return
    // Pick the most recent assistant message; speak it if we haven't yet.
    const last = [...messages].reverse().find((m) => m.role === "assistant" && m.content && !m.ephemeral)
    if (!last || spokenRef.current.has(last.id)) return
    spokenRef.current.add(last.id)
    ttsSpeak({
      speakerId: `assistant-${last.id}`,
      text: stripMarkdownForSpeech(last.content),
      voiceURI: voiceSettings.voice_uri,
      rate: voiceSettings.rate,
      pitch: voiceSettings.pitch,
      language: voiceSettings.language,
    })
  }, [messages, voiceSettings.enable_readback, voiceSettings.auto_read_replies, voiceSettings.voice_uri, voiceSettings.rate, voiceSettings.pitch, voiceSettings.language])
  useEffect(() => () => { ttsStop() }, [])
  useEffect(() => { ttsStop(); spokenRef.current = new Set() }, [convId])
  // Plus-menu workspace creation handler. /v1/artifacts/from-action
  // inserts both a system message and the artifact server-side, and
  // auto-creates the conversation if we don't have one yet - so this
  // works on a brand-new chat. After it returns, switch to the
  // conversation and open Canvas on the new artifact.
  const handleWorkspaceCreated = useCallback((artifactId: string, _action: string, newConvId: string) => {
    if (newConvId !== convId) setConvId(newConvId)
    setCanvasArtifactId(artifactId); setCanvasOpen(true)
    qcRoot.invalidateQueries({ queryKey: ["conv-artifacts", newConvId] })
    qcRoot.invalidateQueries({ queryKey: ["messages", newConvId] })
    qcRoot.invalidateQueries({ queryKey: ["conversations"] })
  }, [qcRoot, convId])

  // Image generation dialog state. The dialog wants a conversationId
  // to attach the artifact to; if there isn't one, /v1/images/generate
  // still returns the file row but no artifact - we still show the
  // file as an inline image in the chat thread.
  const [imageGenOpen, setImageGenOpen] = useState(false)
  const [scheduleQuickOpen, setScheduleQuickOpen] = useState(false)
  const isMobile = useIsMobile()
  // Mobile uses a horizontal scroll-snap layout: pane 0 = chat list,
  // pane 1 = chat thread/composer (or folder view). Default to pane 1
  // so mobile users land in the typing window. Selecting a chat or
  // folder programmatically snaps to pane 1; tapping the back/list
  // button snaps to pane 0.
  const mobilePaneRef = useRef<HTMLDivElement>(null)
  const snapToPane = useCallback((idx: 0 | 1) => {
    const el = mobilePaneRef.current
    if (!el) return
    el.scrollTo({ left: idx * el.clientWidth, behavior: "smooth" })
  }, [])
  const [input, setInput] = useState("")
  const [sending, setSending] = useState(false)
  const [assistant, setAssistant] = useState("auto")
  const [model, setModel] = useState("auto")
  // Thinking/reasoning effort - sticky per browser. "" = provider default.
  const [effort, setEffort] = useState<EffortLevel>(() => {
    try { const v = window.localStorage.getItem("sc_chat_effort"); return (v === "low" || v === "medium" || v === "high" || v === "max") ? v : "high" } catch { return "high" }
  })
  useEffect(() => { try { window.localStorage.setItem("sc_chat_effort", effort) } catch { /* */ } }, [effort])
  // Only send the level when the selected model actually reasons (Auto
  // included - the server drops it otherwise), so the control is never a
  // no-op dummy. Shares the cached models-dashboard query.
  const { data: effortModelsData } = useQuery({ queryKey: ["models-dashboard"], queryFn: () => apiFetch<{ models: ModelInfo[] }>("/v1/models/dashboard") })
  const modelReasons = model === "auto" || modelSupportsReasoning((effortModelsData?.models ?? []).find((m) => m.name === model))
  const effectiveEffort: EffortLevel | undefined = modelReasons ? effort : undefined
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [editingIdx, setEditingIdx] = useState<number | null>(null)
  const [editText, setEditText] = useState("")
  // ── Attachments ─────────────────────────────────────────────────
  // Hook is wired after allProjects is computed below; here we just
  // declare placeholder state so the rest of the component can refer
  // to upload-related dispatch handlers.
  const [uploadErrors, setUploadErrors] = useState<FileValidationError[]>([])
  const [isDragOver, setIsDragOver] = useState(false)
  const dragCounter = useRef(0)
  const [activeSkill, setActiveSkill] = useState<{ slug: string; name: string } | null>(null)
  const [activeProject, setActiveProject] = useState<string | null>(null)
  const [wizardOpen, setWizardOpen] = useState(false)
  // Flow toggle - sticky per session via sessionStorage. Off by default.
  const [flowOn, setFlowOn] = useState<boolean>(() => {
    try { return sessionStorage.getItem("sc_flow") === "on" } catch { return false }
  })
  useEffect(() => {
    try { sessionStorage.setItem("sc_flow", flowOn ? "on" : "off") } catch { /* ignore */ }
  }, [flowOn])
  // Privacy toggle - when on, outgoing messages carry privacy:"required".
  // Resets to off whenever the user switches conversations (the
  // user-visible toggle is per-conversation; persistent visual feedback on
  // already-sent messages comes from message.privacy_tier directly).
  // UI label: "Private" when on, "Standard" when off. The DB column
  // stores 'local' / 'cloud' respectively.
  // Private mode was removed from the UI; the state stays false so the
  // send path (privacy:"required") is simply never taken.
  const [privacyOn] = useState(false)

  // Temporary chat - when on, each message is sent as an ephemeral side-question
  // (mode:"btw"): it uses this conversation's context but is never saved (no
  // message rows, task, or memory writes), and renders with the amber "not
  // saved" styling. Requires an open conversation. Per-session, resets on
  // conversation switch. See doSendBtw / the /btw command for the same path.
  const [temporaryOn, setTemporaryOn] = useState(false)
  // Temporary is scoped to the current chat - leaving it resets to off so you
  // never accidentally keep sending unsaved messages in a different thread.
  useEffect(() => { setTemporaryOn(false) }, [convId])

  // Workstation availability - drives the warning shown beneath the
  // privacy toggle when Private mode is on but the local workstation is
  // unreachable. Hybrid: a 30s GET /v1/workstation/status poll is the
  // baseline source of truth, and a `workstation_availability` WS event
  // patches the state instantly on transitions.
  // wsAvailable's only consumer (the Private-mode warning) was removed; the
  // poll stays but the value is no longer read.
  const [, setWsAvailable] = useState<boolean | null>(null)
  useEffect(() => {
    let cancelled = false
    const fetchStatus = () => {
      apiFetch<{ available: boolean }>("/v1/workstation/status")
        .then((s) => { if (!cancelled) setWsAvailable(s.available) })
        .catch(() => { if (!cancelled) setWsAvailable(false) })
    }
    fetchStatus()
    const id = setInterval(fetchStatus, 30_000)
    return () => { cancelled = true; clearInterval(id) }
  }, [])
  useWebSocket((event) => {
    if (event.type !== "workstation_availability") return
    const to = (event.data as { to?: string }).to
    if (to === "AVAILABLE") setWsAvailable(true)
    else if (to === "UNAVAILABLE") setWsAvailable(false)
  })
  // Pending Flow review - set when Haiku finishes refining and we need user
  // approval before actually sending to the main model.
  const [flowReview, setFlowReview] = useState<{
    original: string
    skillSlug?: string
    projectSlug?: string
    attachmentIds?: string[]
    attachments?: ChatMessage["attachments"]
    flow: FlowMeta | null
    editText: string
    isEditing: boolean
  } | null>(null)
  // True while Haiku is refining - shows a distinct "Flow refining…" indicator
  // instead of the generic Thinking dots.
  const [flowRefining, setFlowRefining] = useState(false)
  const [messageQueue, setMessageQueue] = useState<Array<{ text: string; skill?: string; project?: string; attachmentIds?: string[]; attachments?: ChatMessage["attachments"] }>>([])
  const MAX_QUEUE = 10
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

  // Archived-chats view: the sidebar toggles between the active list and the
  // archived one (?archived=true). Archived chats are hidden by default.
  const [showArchived, setShowArchived] = useState(false)
  const { data: convData, refetch: refetchConvs } = useQuery({ queryKey: ["conversations", showArchived], queryFn: () => apiFetch<{ conversations: Conversation[]; total: number }>(`/v1/conversations?limit=50&source=text${showArchived ? "&archived=true" : ""}`) })
  const { data: assistantsData } = useQuery({ queryKey: ["assistants"], queryFn: () => apiFetch<{ assistants: AssistantInfo[] }>("/v1/assistants") })
  // Always keep a real assistant selected - default to the configured default
  // (falls back to the first) once the roster loads. There are no Auto/None modes.
  useEffect(() => {
    const list = assistantsData?.assistants ?? []
    if (list.length === 0) return
    if (!list.some((a) => a.slug === assistant)) {
      const def = list.find((a) => a.is_default) ?? list[0]
      if (def) setAssistant(def.slug)
    }
  }, [assistantsData, assistant])

  // Context-rot health for the active chat. Re-keys on convId, model,
  // and messages.length so the ring tracks model swaps + new turns
  // without us wiring a manual invalidate after each send.
  const { data: healthData } = useQuery({
    queryKey: ["context-health", convId, model, messages.length],
    queryFn: () => apiFetch<{ context_health: ContextHealth; model: string | null }>(
      `/v1/conversations/${convId}/context-health?model=${encodeURIComponent(model)}`
    ),
    enabled: !!convId,
    staleTime: 5_000,
  })

  // Fork-with-summary - fired from the red-state context-health popover.
  // Server compresses the prior conversation into a single summary and
  // returns the new conversation id; we navigate into it so the user
  // continues from a fresh window. Failures leave the user in place;
  // the server logs the underlying error.
  const [forking, setForking] = useState(false)
  const [forkError, setForkError] = useState<string | null>(null)
  const forkWithSummary = useCallback(async () => {
    if (!convId || forking) return
    setForking(true)
    setForkError(null)
    try {
      const r = await apiFetch<{ conversation_id: string; title: string }>(
        `/v1/conversations/${convId}/fork-with-summary`,
        { method: "POST" },
      )
      setConvId(r.conversation_id)
      qcRoot.invalidateQueries({ queryKey: ["conversations"] })
    } catch (err) {
      setForkError(err instanceof Error ? err.message : "Failed to summarize conversation")
    } finally {
      setForking(false)
    }
  }, [convId, forking, qcRoot])
  useEffect(() => {
    if (!forkError) return
    const t = setTimeout(() => setForkError(null), 6000)
    return () => clearTimeout(t)
  }, [forkError])

  // Fetch skills for slash commands
  const { data: skillsData } = useQuery({ queryKey: ["skills-slash"], queryFn: () => apiFetch<{ skills: Array<{ slug: string; name: string; description: string; category: string | null }> }>("/v1/skills") })
  const skillCommands: SlashCmd[] = (skillsData?.skills ?? []).map((s) => ({
    cmd: `/${s.slug}`,
    desc: `${s.name}${s.category ? ` (${s.category})` : ""}`,
    category: "skill",
  }))

  // Draft persistence: save draft when input changes, restore on conversation switch
  const draftKey = convId ?? "__new__"
  useEffect(() => {
    const saved = draftsRef.current.get(draftKey)
    if (saved !== undefined) setInput(saved)
    else setInput("")
  }, [draftKey])

  const setInputWithDraft = useCallback((val: string) => {
    setInput(val)
    draftsRef.current.set(draftKey, val)
  }, [draftKey])

  // Starter-prompt chips in the empty state prefill the composer via this event.
  useEffect(() => {
    const onStarter = (e: Event) => {
      const text = (e as CustomEvent<string>).detail
      if (typeof text === "string") setInputWithDraft(text)
    }
    window.addEventListener("chat-starter", onStarter)
    return () => window.removeEventListener("chat-starter", onStarter)
  }, [setInputWithDraft])

  useEffect(() => {
    lastConvId = convId // persist so returning to /chat reopens this conversation
    if (!convId) { setMessages([]); return }
    loadConversationMessages(convId).then(setMessages).catch(() => setMessages([]))
  }, [convId])
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }) }, [messages, sending])

  // Actually fire the chat API - used after Flow review (or directly when Flow off).
  const dispatchSend = async (
    promptToSend: string,
    displayText: string,
    flowMeta: FlowMeta | null,
    skillSlug?: string,
    projectSlug?: string,
    attachmentIds?: string[],
    attachments?: ChatMessage["attachments"],
  ) => {
    setSending(true)
    const userMsgId = `temp-${Date.now()}`
    const privacyTier: "local" | "cloud" = privacyOn ? "local" : "cloud"
    const userMsg: ChatMessage = { id: userMsgId, role: "user", content: displayText, created_at: new Date().toISOString(), flow: flowMeta, privacy_tier: privacyTier, attachments, ephemeral: temporaryOn }
    // Temporary chat runs as an ephemeral side-question (mode:"btw"), which the
    // server only supports against an already-open conversation.
    if (temporaryOn && !convId) {
      setMessages((prev) => [...prev, userMsg, {
        id: `sys-${Date.now()}`, role: "assistant", ephemeral: true, created_at: new Date().toISOString(),
        content: "Temporary chat needs an open conversation for context. Send a regular message first (or open a chat), then turn Temporary on.",
      }])
      setSending(false)
      return
    }
    setMessages((prev) => [...prev, userMsg])
    try {
      const result = await sendMessage(promptToSend, {
        assistant,
        conversationId: convId ?? undefined,
        model,
        skill: skillSlug,
        project: projectSlug ?? undefined,
        privacy: privacyOn ? "required" : undefined,
        attachmentIds,
        effort: effectiveEffort || undefined,
        mode: temporaryOn ? "btw" : undefined,
      })
      if (temporaryOn) {
        // Ephemeral - render the reply but never persist (no conv adopt / refetch).
        setMessages((prev) => [...prev, { ...result.message, ephemeral: true }])
      } else {
        setMessages((prev) => [...prev, result.message])
        if (!convId) { setConvId(result.conversationId); refetchConvs() }
        // After send, refetch the message list so the user message
        // shows its attached file bubbles (server-side join).
        qcRoot.invalidateQueries({ queryKey: ["messages", result.conversationId] })
      }
    } catch (err) {
      setMessages((prev) => [...prev, { id: `err-${Date.now()}`, role: "assistant", content: `Error: ${err instanceof Error ? err.message : "Failed"}`, created_at: new Date().toISOString(), ephemeral: temporaryOn }])
    } finally { setSending(false) }
  }

  // Core send - runs Flow refinement (if on) before dispatching. When Flow
  // is on, ALWAYS show the review bubble before anything goes to the main
  // model. The user picks Confirm / Edit / Send Original / Cancel.
  const doSendImmediate = async (text: string, skillSlug?: string, projectSlug?: string, attachmentIds?: string[], attachments?: ChatMessage["attachments"]) => {
    if (!text.trim()) return
    const displayText = skillSlug ? `/${skillSlug} ${text}` : text

    if (flowOn) {
      setFlowRefining(true)
      let flowMeta: FlowMeta | null = null
      try {
        flowMeta = await refineWithFlow(text)
      } catch {
        // Refinement endpoint failed - flowMeta stays null, review still appears
        // with the original prompt as the "rewrite" so the user can edit & send.
      }
      setFlowRefining(false)

      // Always require confirmation when Flow is on. The bubble's edit text
      // defaults to the rewrite if there was one, otherwise the original.
      const editText = (flowMeta?.refined && flowMeta.rewritten_prompt) ? flowMeta.rewritten_prompt : text
      setFlowReview({
        original: text,
        skillSlug,
        projectSlug,
        attachmentIds,
        attachments,
        flow: flowMeta,
        editText,
        isEditing: false,
      })
      return
    }

    // Flow off - straight send.
    await dispatchSend(text, displayText, null, skillSlug, projectSlug, attachmentIds, attachments)
  }

  // Confirm path: user accepted the (possibly edited) refined prompt.
  // The visible bubble shows the refined prompt (what actually went to the
  // model). The original is still available via the Flow chip toggle.
  const confirmFlowReview = async () => {
    if (!flowReview) return
    const finalPrompt = flowReview.editText.trim() || flowReview.original
    const displayText = flowReview.skillSlug ? `/${flowReview.skillSlug} ${finalPrompt}` : finalPrompt
    const meta: FlowMeta = flowReview.flow
      ? { ...flowReview.flow, rewritten_prompt: finalPrompt, prompt: finalPrompt, original_prompt: flowReview.original, refined: true }
      : {
          refined: true, prompt: finalPrompt, original_prompt: flowReview.original,
          rewritten_prompt: finalPrompt, skipped: false, fallback: false, retried: false,
          captured_all_details_first: null, captured_all_details_second: null,
          missing_or_uncertain: null, latency_ms: 0, cost_usd: 0,
        }
    const attachmentIds = flowReview.attachmentIds
    const attachments = flowReview.attachments
    setFlowReview(null)
    await dispatchSend(finalPrompt, displayText, meta, flowReview.skillSlug, flowReview.projectSlug, attachmentIds, attachments)
  }

  // Reject path: user wanted to skip the rewrite and send the original.
  const sendOriginalFromReview = async () => {
    if (!flowReview) return
    const displayText = flowReview.skillSlug ? `/${flowReview.skillSlug} ${flowReview.original}` : flowReview.original
    const attachmentIds = flowReview.attachmentIds
    const attachments = flowReview.attachments
    setFlowReview(null)
    await dispatchSend(flowReview.original, displayText, null, flowReview.skillSlug, flowReview.projectSlug, attachmentIds, attachments)
  }

  // Cancel path: drop the refinement and put the prompt back into the composer.
  const cancelFlowReview = () => {
    if (!flowReview) return
    setInputWithDraft(flowReview.original)
    setFlowReview(null)
  }

  // /btw - ephemeral side-question. Renders a user bubble + assistant
  // bubble locally but never persists server-side. The exchange is
  // visually flagged so the user knows it's not part of the thread on
  // refresh.
  const doSendBtw = async (question: string) => {
    if (!convId) {
      setMessages((prev) => [...prev, {
        id: `sys-${Date.now()}`,
        role: "assistant",
        content: "_/btw_ needs an open conversation. Send a regular message first, then come back to it.",
        created_at: new Date().toISOString(),
      }])
      return
    }
    setSending(true)
    const userMsgId = `btw-user-${Date.now()}`
    const userMsg: ChatMessage = {
      id: userMsgId,
      role: "user",
      content: `/btw ${question}`,
      created_at: new Date().toISOString(),
      ephemeral: true,
    }
    setMessages((prev) => [...prev, userMsg])
    try {
      const result = await sendMessage(question, {
        assistant,
        conversationId: convId,
        model,
        privacy: privacyOn ? "required" : undefined,
        mode: "btw",
        effort: effectiveEffort || undefined,
      })
      setMessages((prev) => [...prev, { ...result.message, ephemeral: true }])
    } catch (err) {
      setMessages((prev) => [...prev, {
        id: `err-${Date.now()}`,
        role: "assistant",
        content: `btw failed: ${err instanceof Error ? err.message : "Unknown error"}`,
        created_at: new Date().toISOString(),
        ephemeral: true,
      }])
    } finally {
      setSending(false)
    }
  }

  // @deep-research - kick off a full Deep Research run from chat. The run
  // executes on the Deep Research page (multi-minute, orchestrator-worker);
  // here we start it and drop a linked status message into the thread.
  const doSendDeepResearch = async (question: string) => {
    setInputWithDraft("")
    if (question.trim().length < 8) {
      setMessages((prev) => [...prev, {
        id: `sys-${Date.now()}`, role: "assistant", created_at: new Date().toISOString(),
        content: "**@deep-research** starts a deep research run from chat.\n\nUsage: `@deep-research <a specific question>` (at least 8 characters).",
      }])
      return
    }
    const userMsg: ChatMessage = { id: `dr-user-${Date.now()}`, role: "user", content: `@deep-research ${question}`, created_at: new Date().toISOString() }
    setMessages((prev) => [...prev, userMsg])
    try {
      const r = await apiFetch<{ id: string }>("/v1/deep-research", { method: "POST", body: JSON.stringify({ question, model: model !== "auto" ? model : undefined }) })
      setMessages((prev) => [...prev, {
        id: `dr-${Date.now()}`, role: "assistant", created_at: new Date().toISOString(),
        content: `Deep research started for **"${question}"**. A lead agent is planning sub-questions and dispatching parallel researchers now; this takes a few minutes.\n\nTrack the live progress and read the finished report on the [Deep Research page](/deep-research).`,
      }])
    } catch (err) {
      setMessages((prev) => [...prev, {
        id: `err-${Date.now()}`, role: "assistant", created_at: new Date().toISOString(),
        content: `Couldn't start deep research: ${err instanceof Error ? err.message : "Unknown error"}`,
      }])
    }
  }

  // /insights - render a report inline. Read-only over cost_log; no
  // persistence beyond the in-memory message list.
  const doSendInsights = async (daysArg: string) => {
    const days = daysArg.trim() ? parseInt(daysArg.trim(), 10) : 7
    if (isNaN(days) || days < 1) {
      setMessages((prev) => [...prev, {
        id: `sys-${Date.now()}`,
        role: "assistant",
        content: "_/insights_ needs a positive integer (default 7, e.g. `/insights 30`).",
        created_at: new Date().toISOString(),
      }])
      return
    }
    setSending(true)
    try {
      const report = await apiFetch<InsightsReport>(`/v1/insights?days=${days}`)
      setMessages((prev) => [...prev, {
        id: `insights-${Date.now()}`,
        role: "assistant",
        content: renderInsightsMarkdown(report),
        created_at: new Date().toISOString(),
      }])
    } catch (err) {
      setMessages((prev) => [...prev, {
        id: `err-${Date.now()}`,
        role: "assistant",
        content: `insights failed: ${err instanceof Error ? err.message : "Unknown error"}`,
        created_at: new Date().toISOString(),
      }])
    } finally {
      setSending(false)
    }
  }

  // Public send - either sends immediately or enqueues if busy
  const doSend = (text: string) => {
    if (!text.trim()) return

    // Slash-prefixed commands that need argument capture: /btw and
    // /insights. These bypass the assistant entirely.
    const trimmed = text.trim()
    // @deep-research mention: route the message to the Deep Research engine
    // instead of a normal chat turn.
    const drMatch = /^@deep[\s-]?research\b[:,]?\s*/i.exec(trimmed)
    if (drMatch) {
      doSendDeepResearch(trimmed.slice(drMatch[0].length).trim())
      return
    }
    if (trimmed === "/btw" || trimmed.startsWith("/btw ")) {
      const q = trimmed.slice(4).trim()
      setInputWithDraft("")
      if (!q) {
        setMessages((prev) => [...prev, {
          id: `sys-${Date.now()}`,
          role: "assistant",
          content: "**/btw** - ask a side question that uses the current conversation as context but isn't saved.\n\nUsage: `/btw <question>`",
          created_at: new Date().toISOString(),
        }])
        return
      }
      doSendBtw(q)
      return
    }
    if (trimmed === "/insights" || trimmed.startsWith("/insights ")) {
      const daysArg = trimmed.slice(9).trim()
      setInputWithDraft("")
      doSendInsights(daysArg)
      return
    }

    const skillSlug = activeSkill?.slug
    const projectSlug = activeProject ?? undefined
    // Block send if any uploads are still in flight or failed; the
    // user can dismiss the failures, then re-send.
    if (!uploads.allReady) return
    if (uploads.hasFailures) return
    setInputWithDraft("")
    // Snapshot the uploaded files BEFORE clearing the tray so the
    // optimistic user message can render image thumbnails / file
    // bubbles immediately. The server's /v1/conversations/:id/messages
    // join would catch up later, but we don't want a flash of empty.
    const attachmentIds = uploads.readyIds.slice()
    const attachmentSnapshots: ChatMessage["attachments"] = uploads.items
      .filter((x) => x.status === "ready" && x.file)
      .map((x) => ({
        id: x.file!.id,
        original_filename: x.file!.original_filename,
        mime_type: x.file!.mime_type,
        size_bytes: x.file!.size_bytes,
        status: x.file!.status,
      }))
    uploads.clear()
    setActiveSkill(null)

    if (sending) {
      if (messageQueue.length < MAX_QUEUE) {
        setMessageQueue((prev) => [...prev, { text, skill: skillSlug, project: projectSlug, attachmentIds, attachments: attachmentSnapshots }])
      }
      return
    }
    doSendImmediate(text, skillSlug, projectSlug, attachmentIds, attachmentSnapshots)
  }

  // Drain the queue: when sending finishes and there are queued messages, send the next one
  useEffect(() => {
    if (!sending && messageQueue.length > 0) {
      const [next, ...rest] = messageQueue
      setMessageQueue(rest)
      doSendImmediate(next.text, next.skill, next.project, next.attachmentIds, next.attachments)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sending])

  const handleRetry = (idx: number) => {
    // Find the user message that preceded this assistant message
    for (let i = idx - 1; i >= 0; i--) {
      if (messages[i].role === "user") {
        // Remove everything from the user message onward and re-send
        const text = messages[i].content
        setMessages((prev) => prev.slice(0, i))
        doSend(text)
        return
      }
    }
  }

  const handleEdit = (idx: number) => {
    setEditingIdx(idx)
    setEditText(messages[idx].content)
  }

  const submitEdit = () => {
    if (editingIdx === null || !editText.trim()) return
    // Remove everything from the edited message onward and re-send with new text
    setMessages((prev) => prev.slice(0, editingIdx))
    setEditingIdx(null)
    doSend(editText)
    setEditText("")
  }

  const handleFeedback = (idx: number, rating: "up" | "down") => {
    setMessages((prev) => prev.map((m, i) => i === idx ? { ...m, feedback: rating } : m))
  }

  const handleBranch = async (messageIndex: number) => {
    if (!convId) return
    try {
      const result = await apiFetch<{ conversation_id: string }>(`/v1/conversations/${convId}/branch`, {
        method: "POST",
        body: JSON.stringify({ message_count: messageIndex + 1 }),
      })
      refetchConvs()
      window.open(`/chat?c=${result.conversation_id}`, "_blank")
    } catch {
      // branch failed silently
    }
  }

  const [reflectingIdx, setReflectingIdx] = useState<number | null>(null)

  const handleReflect = async (messageIndex: number) => {
    const target = messages[messageIndex]
    if (!target || target.role !== "assistant" || !convId) return
    if (reflectingIdx !== null) return // one reflection at a time
    // Persisted messages have UUID ids; locally-injected system messages
    // (e.g. /help) don't and can't be reflected on.
    const uuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (!uuidLike.test(target.id)) return

    setReflectingIdx(messageIndex)
    try {
      const result = await apiFetch<{
        reflection: { id: string; role: "assistant"; content: string; model_used: string | null; created_at: string };
        rewrite:    { id: string; role: "assistant"; content: string; model_used: string | null; created_at: string };
      }>("/v1/chat/reflect", {
        method: "POST",
        body: JSON.stringify({
          conversation_id: convId,
          message_id: target.id,
          ...(model && model !== "auto" ? { model } : {}),
        }),
      })
      // Append the reflection first, pause briefly so the typing indicator
      // separates the two turns visually, then append the rewrite.
      setMessages((prev) => [
        ...prev,
        { id: result.reflection.id, role: "assistant", content: result.reflection.content, model_used: result.reflection.model_used, created_at: result.reflection.created_at },
      ])
      await new Promise((r) => setTimeout(r, 400))
      setMessages((prev) => [
        ...prev,
        { id: result.rewrite.id, role: "assistant", content: result.rewrite.content, model_used: result.rewrite.model_used, created_at: result.rewrite.created_at },
      ])
    } catch (err) {
      setMessages((prev) => [...prev, { id: `err-${Date.now()}`, role: "assistant", content: `Reflect failed: ${err instanceof Error ? err.message : "Unknown error"}`, created_at: new Date().toISOString() }])
    } finally {
      setReflectingIdx(null)
    }
  }

  const handleSlashCommand = (cmd: string) => {
    setInputWithDraft("")
    switch (cmd) {
      case "/clear": setMessages([]); break
      case "/new": setConvId(null); setMessages([]); break
      case "/help": {
        const sysList = SYSTEM_COMMANDS.map((c) => `**${c.cmd}** - ${c.desc}`).join("\n")
        const skillList = skillCommands.map((c) => `**${c.cmd}** - ${c.desc}`).join("\n")
        const helpContent = `### Commands (${SYSTEM_COMMANDS.length})\n${sysList}${skillCommands.length > 0 ? `\n\n### Skills (${skillCommands.length})\n${skillList}` : ""}`
        setMessages((prev) => [...prev, { id: `sys-${Date.now()}`, role: "assistant", content: helpContent, created_at: new Date().toISOString() }])
        break
      }
      case "/status": doSend("What is the current system status?"); break
      case "/cost": doSend("Show today's cost summary"); break
      case "/history": doSend("Show my recent task history"); break
      case "/report": doSend("Show the latest weekly report"); break
      case "/schedule": doSend("List upcoming scheduled tasks"); break
      // /btw needs an argument - picking from the menu prefills the
      // composer rather than firing immediately.
      case "/btw": setInputWithDraft("/btw "); textareaRef.current?.focus(); break
      // /insights runs immediately on default 7-day window. Users who
      // want a different window type "/insights 30" instead.
      case "/insights": doSendInsights(""); break
      default: {
        // Commands with args
        if (cmd.startsWith("/model ")) { setModel(cmd.slice(7).trim()); break }
        if (cmd.startsWith("/effort ") || cmd.startsWith("/intelligence ")) {
          const lvl = cmd.slice(cmd.indexOf(" ") + 1).trim().toLowerCase()
          if (lvl === "low" || lvl === "medium" || lvl === "high" || lvl === "max") setEffort(lvl)
          break
        }
        if (cmd.startsWith("/assistant ")) { setAssistant(cmd.slice(11).trim()); break }
        if (cmd.startsWith("/project ")) { /* TODO: wire project switching */ break }
        // Skill commands: /agent-kanban → set active skill chip, clear input, focus
        const matchedSkill = skillsData?.skills?.find((s) => `/${s.slug}` === cmd)
        if (matchedSkill) {
          setActiveSkill({ slug: matchedSkill.slug, name: matchedSkill.name })
          setInputWithDraft("")
          textareaRef.current?.focus()
          break
        }
        break
      }
    }
  }

  const handleFileSelect = () => { fileInputRef.current?.click() }
  const handleFilesChosen = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? [])
    if (files.length > 0) uploads.addFiles(files)
    e.target.value = "" // reset so same file can be re-selected
  }
  // Drag and drop on the chat surface. We use a counter to avoid the
  // dragenter/dragleave flicker that fires on every child element.
  const handleDragEnter = (e: React.DragEvent) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return
    dragCounter.current += 1
    if (dragCounter.current === 1) setIsDragOver(true)
  }
  const handleDragLeave = () => {
    dragCounter.current = Math.max(0, dragCounter.current - 1)
    if (dragCounter.current === 0) setIsDragOver(false)
  }
  const handleDragOver = (e: React.DragEvent) => {
    if (Array.from(e.dataTransfer?.types ?? []).includes("Files")) {
      e.preventDefault(); e.dataTransfer.dropEffect = "copy"
    }
  }
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    dragCounter.current = 0
    setIsDragOver(false)
    const files = Array.from(e.dataTransfer?.files ?? [])
    if (files.length > 0) uploads.addFiles(files)
  }
  // Paste-from-clipboard: image data lands on the textarea/composer
  // as a DataTransferItem with kind === 'file'.
  const handlePasteFiles = (e: React.ClipboardEvent) => {
    const items = Array.from(e.clipboardData?.items ?? [])
    const files = items
      .filter((it) => it.kind === "file")
      .map((it) => it.getAsFile())
      .filter((f): f is File => !!f)
    if (files.length > 0) {
      uploads.addFiles(files)
      e.preventDefault()
    }
  }

  const conversations = convData?.conversations ?? []

  // Selection callbacks - same effect on both layouts, plus snap to
  // pane 1 (chat/folder view) on mobile so the user lands in the
  // typing window immediately after picking something.
  //
  // Project-context auto-wire: clicking an existing chat adopts its
  // folder as activeProject so any follow-up message (and any
  // implicit new-conversation creation) stays in the same folder.
  // Clicking a folder header sets activeProject to that folder's
  // slug so the "New chat in {folder}" button - which only clears
  // the chat focus, not the project - files the next message into
  // the right place automatically.
  const allProjects = folderProjectsData?.projects ?? []
  const projectIdForUpload = activeProject ? (allProjects.find((p) => p.slug === activeProject)?.id ?? null) : null
  const uploads = useFileUploads({
    conversationId: convId,
    projectId: projectIdForUpload,
    onError: setUploadErrors,
  })
  const handleSelect = (id: string) => {
    setConvId(id); setSelectedFolderId(null)
    const target = conversations.find((c) => c.id === id)
    setActiveProject(target?.project_slug ?? null)
    if (isMobile) snapToPane(1)
  }
  const handleSelectFolder = (id: string) => {
    setSelectedFolderId(id); setConvId(null); setMessages([])
    const proj = allProjects.find((p) => p.id === id)
    if (proj) setActiveProject(proj.slug)
    if (isMobile) snapToPane(1)
  }
  const handleNewChat = () => {
    setConvId(null); setMessages([]); setSelectedFolderId(null)
    setActiveProject(null)
    if (isMobile) snapToPane(1)
  }
  // "New chat in {folder}" from the FolderView. Keeps activeProject
  // pointed at this folder so the next message files into it.
  const handleNewChatInFolder = (projectSlug: string) => {
    setConvId(null); setMessages([]); setSelectedFolderId(null)
    setActiveProject(projectSlug)
    if (isMobile) snapToPane(1)
  }

  // Outer container + sidebar wrapper class swaps between layouts.
  // Mobile: horizontal scroll-snap with two w-screen panes, height
  //         clamped to dvh minus mobile header (3rem) + bottom nav
  //         (4.5rem) so the chat area "fits on one screen" and the
  //         composer sits above the BottomNav, not behind it.
  // Desktop: existing flex split, w-64 sidebar.
  // Mobile uses 100svh (small viewport - bars-visible state) instead
  // of 100dvh because iOS Safari shrinks/grows the URL bar as the
  // user interacts, and 100dvh follows it. The content area would
  // shift up and down on every URL-bar transition - exactly the
  // "moves around too much" complaint. svh holds steady at the
  // smallest possible viewport, which means there may be a bit of
  // unused space when bars hide, but the layout never jumps.
  //
  // Margin must match the parent shell's padding exactly. AppShell
  // mobile main uses `px-4 py-4` (16px). The legacy `-m-6` (24px)
  // overshoots by 8px each side → 16px wider than viewport →
  // iPhone shows a left sliver from horizontal overflow. Use
  // `-mx-4 -my-4` on mobile to escape AppShell padding precisely.
  // Desktop Layout uses `p-6`, so `-m-6` stays correct there.
  // overscroll-behavior:contain stops the snap scroller from
  // rubber-banding into the AppShell scroll context on iOS.
  // sc-shell-root: when an animated background is active (data-sc-bg),
  // index.css turns this base fill transparent so the app-wide canvas
  // shows through the (transparent) message thread - the chat is no
  // longer its own opaque overlay. Surfaces (bubbles, composer card,
  // sidebar) keep their own bg-sc-* so content stays readable.
  const outerClass = isMobile
    ? "sc-shell-root flex -mx-4 -my-4 bg-sc-bg overflow-x-auto overflow-y-hidden snap-x snap-mandatory h-[calc(100svh-3rem-4.5rem)] overscroll-x-contain"
    : "sc-shell-root flex h-[calc(100vh-3.5rem)] -m-6 bg-sc-bg"
  const sidebarWrapClass = isMobile ? "w-screen shrink-0 snap-start snap-always h-full" : ""
  const chatWrapClass = isMobile
    ? "w-screen shrink-0 snap-start snap-always h-full flex flex-col min-w-0 relative"
    : "flex-1 flex flex-col min-w-0 relative"

  return (
    <div className={outerClass} ref={isMobile ? mobilePaneRef : undefined}>
      {/* Sidebar pane. On mobile always rendered (it's pane 0).
          On desktop honors sidebarOpen toggle. */}
      {(isMobile || sidebarOpen) && (
        <div className={sidebarWrapClass}>
          <ChatSidebar
            conversations={conversations}
            activeId={convId}
            activeFolderId={selectedFolderId}
            isMobile={isMobile}
            onSelect={handleSelect}
            onSelectFolder={handleSelectFolder}
            onNew={handleNewChat}
            showArchived={showArchived}
            onToggleArchived={() => setShowArchived((v) => !v)}
          />
        </div>
      )}
      <div
        className={chatWrapClass}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* Drop files anywhere in the chat pane (thread OR the composer). */}
        <DropOverlay visible={isDragOver} />
        {/* Header - sc-chrome so fullscreen background mode clears its
            fill (panels mode keeps it for readability). relative z-30 lifts it
            (and its dropdown menus) above the messages panel, which is later in
            the DOM - otherwise the selector dropdowns render behind chat bubbles. */}
        <div className="relative z-30 sc-chrome border-b border-sc-border px-4 py-2.5 flex items-center gap-x-3 gap-y-2 flex-wrap shrink-0 bg-sc-bg">
          <button
            onClick={() => isMobile ? snapToPane(0) : setSidebarOpen((prev) => !prev)}
            className="p-1.5 rounded-lg text-sc-muted hover:text-sc-text hover:bg-sc-elevated transition-colors"
            title={isMobile ? "Back to chats (or swipe)" : (sidebarOpen ? "Hide sidebar" : "Show sidebar")}
          >
            {sidebarOpen || isMobile ? <PanelLeftClose size={18} /> : <PanelLeftOpen size={18} />}
          </button>
          <div className="flex-1 text-center flex items-center justify-center gap-2 flex-wrap">
            {activeProject && (() => {
              const proj = allProjects.find((p) => p.slug === activeProject)
              const name = proj?.name ?? activeProject
              return (
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sc-accent/15 border border-sc-accent/30 text-sc-accent text-[10px] font-medium shrink-0"
                  title={`Chatting in folder "${name}". New messages will be filed here.`}
                >
                  <Folder size={10} />in {name}
                </span>
              )
            })()}
          </div>
          {/* Artifacts pill - visible when this chat has any
              artifacts and the Canvas panel is closed. Clicking
              opens the most recent artifact; long-press / hover
              shows the full list as a dropdown. Lets users return
              to a previously-generated Canvas without scrolling
              back through the chat to find the card. */}
          {convArtifacts.length > 0 && !canvasOpen && (
            <ArtifactsHeaderButton
              artifacts={convArtifacts}
              onOpen={(id) => openArtifactInCanvas(id)}
            />
          )}
          {/* Assistant switcher. Voice/audio config now lives in the + menu. */}
          <AssistantButton active={assistant} onSelect={setAssistant} />
          {/* Temporary chat toggle - kept on row 1 next to the assistant.
              Icon-only so it never resizes/shifts the bar. Lights up amber
              when on and shows a floating disclaimer popover (absolutely
              positioned, so it doesn't push layout). */}
          <div className="relative">
            <button
              onClick={() => setTemporaryOn((v) => !v)}
              aria-pressed={temporaryOn}
              aria-label="Temporary chat"
              title="Temporary chat - messages use this chat's context but aren't saved"
              className={`p-1.5 rounded-full transition-colors ${
                temporaryOn
                  ? "bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/40"
                  : "text-sc-muted hover:text-sc-text hover:bg-sc-elevated"
              }`}
            >
              <Clock size={15} />
            </button>
            {temporaryOn && (
              <div className="absolute top-full right-0 mt-2 z-40 w-60 rounded-lg border border-amber-500/40 bg-sc-bg-raised shadow-xl p-2.5 text-[11px] leading-snug text-amber-200/90">
                <div className="flex items-center gap-1.5 font-medium text-amber-300 mb-0.5">
                  <Clock size={11} /> Temporary chat
                </div>
                Messages use this conversation&apos;s context but aren&apos;t saved. Turn off to resume the saved thread.
              </div>
            )}
          </div>
          {/* Model + its trailing controls. On mobile these drop to a
              permanent second row (basis-full) and right-align (justify-end)
              so the model pill matches the assistant pill above it AND the
              right-anchored dropdown opens into view instead of off the left
              edge. sm:contents flattens the wrapper back into the header so
              desktop stays a single row. */}
          <div className="flex items-center justify-end gap-2 basis-full sm:basis-auto sm:contents min-w-0">
          <ModelSelector value={model} onChange={setModel} effort={effort} onEffortChange={setEffort} />
          {healthData?.context_health && (
            <ContextHealthRing
              health={healthData.context_health}
              onFork={forkWithSummary}
              forking={forking}
            />
          )}
          </div>
        </div>
        {forkError && (
          <div className="shrink-0 px-4 pt-2">
            <div className="max-w-3xl mx-auto flex items-center gap-2 px-3 py-1.5 rounded-lg border border-sc-error/40 bg-red-950/40 text-sc-error text-xs">
              <span>Couldn't summarize: {forkError}</span>
            </div>
          </div>
        )}

        {/* Privacy banner - shown whenever Private mode is currently active for this conversation. */}
        {privacyOn && (
          <div className="shrink-0 px-4 pt-2">
            <div className="max-w-3xl mx-auto flex items-center gap-2 px-3 py-1.5 rounded-lg border border-emerald-500/40 bg-emerald-950/40 text-emerald-300 text-xs">
              <Lock size={12} className="fill-emerald-400/40 shrink-0" />
              <span>Private mode active - new messages route to the local workstation only, never to cloud LLMs.</span>
            </div>
          </div>
        )}

        {/* Folder landing view - replaces the chat thread + composer
            in the center pane when the user clicks a folder in the
            sidebar. Picking a chat from the list returns to the
            normal chat experience by clearing selectedFolderId. */}
        {selectedFolderId && !convId && (() => {
          const proj = (folderProjectsData?.projects ?? []).find((p) => p.id === selectedFolderId)
          if (!proj) return null
          const folderChats = conversations
            .filter((c) => c.project_id === selectedFolderId)
            .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime())
          return (
            <FolderView
              project={proj}
              conversations={folderChats}
              onSelectChat={(id) => {
                setConvId(id); setSelectedFolderId(null)
                const target = conversations.find((c) => c.id === id)
                setActiveProject(target?.project_slug ?? proj.slug)
              }}
              onNewChat={() => handleNewChatInFolder(proj.slug)}
              onUnselectFolder={() => setSelectedFolderId(null)}
            />
          )
        })()}

        {/* Thread - hidden while a folder landing view is active */}
        {/* Thread.
            - overflow-hidden when there are no messages and nothing
              is sending - empty state shouldn't scroll, especially
              on mobile where any drag turns into a swipe-pane
              gesture or page bounce.
            - More horizontal breathing room on mobile (px-5) and a
              touch more on desktop (px-6) so user/assistant bubbles
              don't kiss the viewport edge. Inner column stays at
              max-w-3xl mx-auto so it remains centered regardless of
              viewport width. */}
        <div
          ref={scrollRef}
          className={`relative flex-1 chat-thread-scroll ${
            isInFolderView ? "hidden" : ""
          } ${
            messages.length === 0 && !sending ? "overflow-hidden" : "overflow-y-auto"
          }`}
        >
          <div className={`max-w-3xl mx-auto py-6 min-h-full flex flex-col ${isMobile ? "px-3" : "px-6"}`}>
            {messages.length === 0 && !sending && <EmptyState />}
            <div className="flex-1">
              {messages.map((m, i) => {
                if (m.role === "user") {
                  if (editingIdx === i) {
                    return (
                      <div key={m.id} className="flex justify-end mb-6">
                        <div className="bg-sc-bubble-user rounded-2xl px-4 py-3 max-w-[85%]">
                          <textarea value={editText} onChange={(e) => setEditText(e.target.value)} rows={3} className="w-full bg-transparent text-sc-text text-base focus:outline-none resize-none" />
                          <div className="flex justify-end gap-2 mt-2">
                            <button onClick={() => setEditingIdx(null)} className="px-3 py-1 text-xs text-sc-muted hover:text-sc-text"><X size={14} /></button>
                            <button onClick={submitEdit} className="px-3 py-1 text-xs bg-sc-accent text-white rounded-lg hover:brightness-110">Send edit</button>
                          </div>
                        </div>
                      </div>
                    )
                  }
                  return <UserBubble key={m.id} content={m.content} onEdit={() => handleEdit(i)} flow={m.flow} privacyTier={m.privacy_tier} ephemeral={m.ephemeral} messageId={m.id} voiceSettings={voiceSettings} attachments={m.attachments} />
                }
                const hasPriorUser = messages.slice(0, i).some((p) => p.role === "user")
                const msgArtifacts = artifactsByMessageId.get(m.id) ?? []
                return (
                  <div key={m.id}>
                    <AssistantBlock
                      message={m}
                      onRetry={() => handleRetry(i)}
                      onFeedback={(r) => handleFeedback(i, r)}
                      onBranch={() => handleBranch(i)}
                      onReflect={() => handleReflect(i)}
                      canReflect={!!convId && hasPriorUser}
                      reflecting={reflectingIdx === i}
                      activeModel={model}
                      voiceSettings={voiceSettings}
                    />
                    {/* Artifact cards generated by this assistant
                        message (file_writes, code-block extracts).
                        Cards render below the message body so the
                        prose stays primary; the user sees a clear
                        "Open in Canvas" button beside each. */}
                    {msgArtifacts.map((a) => (
                      <ArtifactCard
                        key={a.id}
                        artifact={a}
                        onOpen={() => openArtifactInCanvas(a.id)}
                        onReply={() => setInputWithDraft(`Re: "${a.title}" - `)}
                        onCopyPath={async () => {
                          const t = a.file_path ?? a.id
                          try { await navigator.clipboard.writeText(t) } catch { /* */ }
                        }}
                        onRemove={async () => {
                          await apiFetch(`/v1/artifacts/${a.id}`, { method: "DELETE" })
                          qcRoot.invalidateQueries({ queryKey: ["conv-artifacts", convId] })
                          if (canvasArtifactId === a.id) { setCanvasArtifactId(null); setCanvasOpen(false) }
                        }}
                      />
                    ))}
                  </div>
                )
              })}
              {sending && <ThinkingDots />}
              {flowRefining && (
                <div className="mb-6 flex items-center gap-2 text-sm text-sc-accent animate-[fadeSlideIn_150ms_ease-out]">
                  <Loader2 size={14} className="animate-spin" />
                  <Zap size={12} className="fill-blue-400" />
                  <span>Flow is refining your prompt with Haiku…</span>
                </div>
              )}
              {flowReview && (
                <div className="mb-6 animate-[fadeSlideIn_200ms_ease-out]">
                  <div className="flex items-center gap-2 mb-2">
                    <Zap size={12} className="text-sc-accent fill-blue-400" />
                    <span className="text-xs text-sc-muted">
                      {flowReview.flow?.refined ? "Flow refined your prompt - review before sending"
                        : flowReview.flow?.fallback ? `Flow couldn't refine: ${flowReview.flow.fallback_reason ?? "rewrite failed"}. Edit or send original.`
                        : flowReview.flow?.skipped ? `Flow skipped: ${flowReview.flow.skip_reason ?? "short prompt"}. Confirm to send.`
                        : "Flow couldn't reach Haiku. Edit or send original."}
                    </span>
                  </div>
                  <div className="rounded-2xl border border-sc-accent/30 bg-sc-accent/5 p-4">
                    <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-2">Original</div>
                    <div className="text-xs text-sc-muted whitespace-pre-wrap leading-relaxed mb-3 line-clamp-3">{flowReview.original}</div>

                    <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-2 flex items-center justify-between">
                      <span>{flowReview.flow?.refined ? "Refined prompt" : "Edit before sending"}</span>
                      {!flowReview.isEditing && (
                        <button onClick={() => setFlowReview({ ...flowReview, isEditing: true })}
                          className="text-sc-accent hover:text-sc-accent-hover normal-case tracking-normal flex items-center gap-1">
                          <Pencil size={10} /> Edit
                        </button>
                      )}
                    </div>
                    {flowReview.isEditing ? (
                      <textarea
                        value={flowReview.editText}
                        onChange={(e) => setFlowReview({ ...flowReview, editText: e.target.value })}
                        rows={Math.min(12, Math.max(4, flowReview.editText.split("\n").length))}
                        autoFocus
                        className="w-full bg-sc-elevated border border-sc-border rounded-lg px-3 py-2 text-sm text-sc-text resize-y mb-3 focus:outline-none focus:border-sc-accent-hover/50"
                      />
                    ) : (
                      <div className="text-sm text-sc-text whitespace-pre-wrap leading-relaxed bg-sc-elevated rounded-lg p-3 mb-3">{flowReview.editText}</div>
                    )}

                    {flowReview.flow?.missing_or_uncertain && flowReview.flow.missing_or_uncertain.length > 0 && (
                      <div className="text-[10px] text-yellow-400/80 mb-3">
                        Uncertain: {flowReview.flow.missing_or_uncertain.join(", ")}
                      </div>
                    )}

                    <div className="flex flex-wrap gap-2">
                      <button onClick={confirmFlowReview} disabled={!flowReview.editText.trim()}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">
                        <Check size={12} /> {flowReview.isEditing ? "Confirm & send" : "Send refined"}
                      </button>
                      {!flowReview.isEditing && (
                        <button onClick={() => setFlowReview({ ...flowReview, isEditing: true })}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-sc-elevated text-sc-text border border-sc-border hover:border-sc-meta">
                          <Pencil size={12} /> Edit
                        </button>
                      )}
                      <button onClick={sendOriginalFromReview}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-sc-elevated text-sc-muted border border-sc-border hover:border-sc-meta">
                        Send original
                      </button>
                      <button onClick={cancelFlowReview}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-sc-dim hover:text-sc-text">
                        <X size={12} /> Cancel
                      </button>
                    </div>
                  </div>
                </div>
              )}
              <div ref={bottomRef} />
            </div>
          </div>
        </div>

        <ScrollToBottom scrollRef={scrollRef} />

        {/* Message queue bubbles */}
        {messageQueue.length > 0 && (
          <div className="px-4 pb-2"><div className="max-w-3xl mx-auto">
            <div className="flex flex-col gap-1">
              {messageQueue.map((q, i) => (
                <div key={i} className="flex items-center justify-between gap-2 px-3 py-1.5 bg-sc-elevated border border-sc-border rounded-lg animate-[fadeSlideIn_150ms_ease-out]">
                  <div className="flex items-center gap-2 min-w-0">
                    {q.skill && <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-sc-completion/15 text-sc-completion shrink-0">/{q.skill}</span>}
                    <span className="text-sm text-sc-text truncate">{q.text}</span>
                  </div>
                  <button onClick={() => setMessageQueue((prev) => prev.filter((_, j) => j !== i))} className="text-sc-muted hover:text-sc-error shrink-0" title="Remove from queue"><X size={12} /></button>
                </div>
              ))}
            </div>
          </div></div>
        )}

        {/* Attachment tray (uploads in flight + ready) */}
        <AttachmentTray
          items={uploads.items}
          errors={uploadErrors}
          onRemove={uploads.remove}
          onRetry={uploads.retry}
          onDismissError={() => setUploadErrors([])}
          projectId={projectIdForUpload}
        />

        {/* Composer - hidden while a folder landing view is active.
            Horizontal padding mirrors the thread (px-5 mobile, px-6
            desktop) so the typing area sits flush above messages
            with consistent edges. */}
        <div className={`shrink-0 pt-2 pb-4 ${isMobile ? "px-3" : "px-6"} bg-gradient-to-t from-sc-bg from-80% to-transparent ${isInFolderView ? "hidden" : ""}`}>

          <div className="max-w-3xl mx-auto">
            <div className="rounded-3xl border border-sc-border bg-sc-surface shadow-sm p-3 focus-within:border-sc-border-strong transition-colors">
              {/* Active skill chip */}
              {activeSkill && (
                <div className="flex items-center gap-1 mb-2">
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-sc-completion/15 border border-sc-completion/30 text-sc-completion text-xs font-medium">
                    <span className="font-mono">/{activeSkill.slug}</span>
                    <span className="text-sc-muted">·</span>
                    <span className="text-sc-text">{activeSkill.name}</span>
                    <button onClick={() => setActiveSkill(null)} className="ml-0.5 hover:text-sc-error transition-colors"><X size={12} /></button>
                  </span>
                </div>
              )}
              <div onPaste={handlePasteFiles}>
                <AutoTextarea value={input} onChange={setInputWithDraft} onSubmit={() => doSend(input)} onSlashSelect={handleSlashCommand} disabled={sending} placeholder={activeSkill ? `Describe what you want ${activeSkill.name} to do…` : "Message SandCastles…"} skills={skillCommands} textareaRef={textareaRef} />
              </div>
              <div className="flex items-center justify-between mt-2 pt-1">
                <div className="flex items-center gap-1">
                  <PlusMenu
                    conversationId={convId}
                    projectId={activeProject ? (allProjects.find((p) => p.slug === activeProject)?.id ?? null) : null}
                    onCreatedArtifact={handleWorkspaceCreated}
                    onOpenImageGen={() => setImageGenOpen(true)}
                    onImprovePrompt={() => setWizardOpen(true)}
                    flowOn={flowOn}
                    onToggleFlow={() => setFlowOn((v) => !v)}
                    voiceControl={<VoiceSettingsPopover settings={voiceSettings} onChange={setVoice} />}
                    actions={[
                      { key: "folders", label: "Folders", hint: "File this chat into a project folder",
                        control: <ProjectButton activeProject={activeProject} onSelect={setActiveProject} /> },
                      { key: "agents", label: "Agents", hint: "Hand this off to an autonomous agent",
                        control: <AgentButton input={input} onLaunched={() => setInputWithDraft("")} /> },
                      { key: "connections", label: "Connections", hint: "Connected integrations & tools",
                        control: <ConnectionsMenu /> },
                      { key: "mcp", label: "MCP", hint: "MCP servers for this assistant",
                        control: <McpButton assistantSlug={assistant} /> },
                      { key: "assistants", label: "Assistants", hint: "Route this chat through an assistant",
                        control: <AssistantButton active={assistant} onSelect={setAssistant} /> },
                      { key: "schedules", label: "Scheduled Tasks", hint: "Create a scheduled task from a description",
                        control: (
                          <button onClick={() => setScheduleQuickOpen(true)} title="Schedule a task"
                            className="p-1.5 rounded-full text-purple-400 hover:text-purple-300 hover:bg-sc-elevated transition-colors">
                            <CalendarClock size={16} />
                          </button>
                        ) },
                    ]}
                  />
                  <button onClick={handleFileSelect} className="p-1.5 text-sc-muted hover:text-sc-text transition-colors" title="Attach files"><Paperclip size={18} /></button>
                  <MicButton
                    language={voiceSettings.language}
                    onTranscript={(text, isFinal) => {
                      // While the user is speaking, swap the input
                      // contents to the in-progress transcript.
                      // Track interim length so we can replace just
                      // the trailing portion when each new chunk
                      // arrives (avoids blowing away typed text).
                      if (!isFinal) {
                        const base = input.slice(0, input.length - lastInterimRef.current.length)
                        const next = base + text
                        lastInterimRef.current = text
                        setInputWithDraft(next)
                      } else {
                        const base = input.slice(0, input.length - lastInterimRef.current.length)
                        const next = (base + text).trim()
                        lastInterimRef.current = ""
                        setInputWithDraft(next)
                      }
                    }}
                    onFinal={(text) => {
                      lastInterimRef.current = ""
                      if (voiceSettings.auto_send_after_voice && text.trim()) {
                        doSend(text.trim())
                      }
                    }}
                  />
                  {/* Voice config + assistants moved to the top bar; folders,
                      agents, connections, MCP, improve-prompt and Flow moved
                      into the + menu - keeps this bar to a small list. */}
                  <input ref={fileInputRef} type="file" multiple accept="image/*,.pdf,.txt,.md,.csv,.json,.yaml,.yml,.js,.ts,.py,.sh" className="hidden" onChange={handleFilesChosen} />
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => doSend(input)}
                    disabled={!input.trim() || (sending && messageQueue.length >= MAX_QUEUE)}
                    className={`p-2 rounded-full hover:brightness-110 disabled:opacity-30 disabled:cursor-not-allowed transition-all shrink-0 ${sending && input.trim() ? "bg-sc-verb-cyan text-sc-bg" : "bg-sc-accent text-white"}`}
                    title={sending && input.trim() ? "Add to queue" : "Send message"}
                  >
                    {sending && input.trim() ? <ListPlus size={16} /> : <Send size={16} />}
                  </button>
                </div>
              </div>
            </div>
            <p className="text-center text-xs text-sc-dim mt-2">SandCastles can make mistakes. Verify important information.</p>
          </div>
        </div>
      </div>

      {/* Canvas right-side panel - chat-attached artifact viewer.
          Desktop: width is user-resizable via the drag strip on the
          left edge (and persists to localStorage). The Expand button
          toggles between the user's saved width and a wide snap.
          Mobile: full-screen overlay. */}
      {canvasOpen && canvasArtifactId && !isMobile && (
        <div
          className="relative shrink-0 h-full border-l border-sc-border"
          style={{ width: `${clampCanvasWidth(canvasExpanded ? CANVAS_WIDTH_WIDE : canvasWidth)}px` }}
        >
          <ResizeHandle
            onResize={(w) => {
              if (canvasExpanded) setCanvasExpanded(false)
              setCanvasWidthClamped(w)
            }}
            onCommit={(w) => setCanvasWidthClamped(w)}
          />
          <CanvasSidePanel
            artifactId={canvasArtifactId}
            expanded={canvasExpanded}
            onClose={() => setCanvasOpen(false)}
            onToggleExpand={() => setCanvasExpanded((e) => !e)}
            onSelectArtifact={(id) => setCanvasArtifactId(id)}
          />
        </div>
      )}
      {canvasOpen && canvasArtifactId && isMobile && (
        <div className="fixed inset-0 z-50 bg-sc-bg">
          <CanvasSidePanel
            artifactId={canvasArtifactId}
            expanded
            onClose={() => setCanvasOpen(false)}
            onToggleExpand={() => setCanvasExpanded((e) => !e)}
            onSelectArtifact={(id) => setCanvasArtifactId(id)}
          />
        </div>
      )}

      {scheduleQuickOpen && (
        <ScheduleQuickCreate projectId={projectIdForUpload} onClose={() => setScheduleQuickOpen(false)} />
      )}
      {imageGenOpen && (
        <ImageGenDialog
          conversationId={convId}
          projectId={projectIdForUpload}
          onClose={() => setImageGenOpen(false)}
          onGenerated={async ({ artifactId, conversationId: dlgConvId }) => {
            setImageGenOpen(false)
            // If the route created an artifact (i.e. there was a
            // conversation), open Canvas on it. The conversation id
            // we pass in must match what we already have - so just
            // refresh the artifact list.
            if (artifactId) {
              setCanvasArtifactId(artifactId); setCanvasOpen(true)
              qcRoot.invalidateQueries({ queryKey: ["conv-artifacts", dlgConvId] })
            }
            qcRoot.invalidateQueries({ queryKey: ["messages", dlgConvId] })
          }}
        />
      )}

      {wizardOpen && (
        <ChatPromptWizard
          initialDraft={input}
          onClose={() => setWizardOpen(false)}
          onUsePrompt={(text) => { setInputWithDraft(text); textareaRef.current?.focus() }}
          activeModel={model}
        />
      )}
    </div>
  )
}
