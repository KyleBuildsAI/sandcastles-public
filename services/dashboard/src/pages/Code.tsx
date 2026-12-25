/**
 * Code - the embedded agentic coding workbench (Claude Code style).
 * Desktop: three panes - sessions rail, conversation, workspace file
 * explorer. Mobile: a single-pane flow (sessions list -> full-height chat,
 * files as a full-screen overlay) with a safe-area-aware sticky composer.
 * Every agent action streams into the transcript as an expandable step;
 * file writes render as reviewable diffs.
 */
import { useState, useEffect, useRef } from "react"
import { createPortal } from "react-dom"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { apiFetch } from "../lib/api"
import { useIsMobile } from "../hooks/useIsMobile"
import FileExplorer from "../components/code/FileExplorer"
import FileViewer from "../components/code/FileViewer"
import DiffView from "../components/code/DiffView"
import { uploadToWorkspace } from "../components/code/upload"
import {
  Check, ChevronDown, ChevronLeft, Code2, FileEdit, FileText, Folder, FolderOpen,
  History, Info, Loader2, Paperclip, Pencil, Plus, RotateCcw, Send,
  Terminal as TerminalIcon, Trash2, X,
} from "../components/lucide"

interface SessionListItem { id: string; title: string; workspace: string; status: string; message_count: number; updated_at: string }
interface Entry { role: "user" | "assistant" | "step"; content: string; tool?: string; detail?: string; at: string }
interface Session { id: string; title: string; workspace: string; status: string; model: string | null; messages: Entry[]; error: string | null }
interface Checkpoint { id: string; file_path: string; created_file: boolean; label: string; created_at: string }

const TOOL_ICON: Record<string, React.ReactNode> = {
  list_files: <FolderOpen size={12} />,
  read_file: <FileText size={12} />,
  write_file: <Pencil size={12} />,
  edit_file: <FileEdit size={12} />,
  run_command: <TerminalIcon size={12} />,
  rewind: <RotateCcw size={12} />,
}

const EXPLAINER_KEY = "sc-code-explainer-hidden"

/* ------------------------------- pieces ------------------------------- */

function ExplainerCard({ onDismiss }: { onDismiss: () => void }) {
  return (
    <div className="rounded-xl border border-sc-accent/25 bg-sc-accent/[0.05] p-4 relative shrink-0 mb-3">
      <button onClick={onDismiss} className="absolute top-2.5 right-2.5 p-1 rounded text-sc-dim hover:text-white" title="Hide">
        <X size={13} />
      </button>
      <h2 className="text-sm font-semibold text-white mb-1.5">How this works (no developer speak)</h2>
      <p className="text-sm text-sc-text leading-relaxed">
        You describe what you want built or fixed in normal language. An AI coding assistant works on it the way a
        programmer would: it looks at the files in its project folder, writes or edits the code, and runs it to check
        that it works, fixing its own mistakes along the way. Every step shows up in the conversation as a chip you
        can tap to see details, file changes appear as red/green diffs, and the Files panel shows the project folder
        itself: browse, open, upload, or download anything. Each session has its own folder, so experiments stay tidy.
      </p>
    </div>
  )
}

function StepChip({ entry }: { entry: Entry }) {
  const [open, setOpen] = useState(false)
  const isDiffTool = entry.tool === "write_file" || entry.tool === "edit_file"
  let exitCode: number | null = null
  if (entry.tool === "run_command" && entry.detail) {
    const match = entry.detail.match(/^exit code: (\d+)/)
    if (match) exitCode = Number(match[1])
  }
  const diffText = isDiffTool && entry.detail ? entry.detail.replace(/^(Wrote|Edited) [^\n]*\n?/, "") : ""
  return (
    <div className="ml-1">
      <button onClick={() => setOpen((value) => !value)}
        className="inline-flex items-center gap-1.5 text-[11px] px-2 py-1 rounded-md border border-sc-border bg-sc-bg-raised text-sc-muted hover:text-sc-text hover:border-sc-border-strong transition-colors max-w-full min-h-[28px]">
        <span className="text-sc-accent shrink-0">{TOOL_ICON[entry.tool ?? ""] ?? <TerminalIcon size={12} />}</span>
        {exitCode !== null && <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${exitCode === 0 ? "bg-emerald-400" : "bg-red-400"}`} title={`exit code ${exitCode}`} />}
        <span className="truncate">{entry.content}</span>
        {entry.detail && <ChevronDown size={11} className={`shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />}
      </button>
      {open && entry.detail && (
        <div className="mt-1 p-2.5 rounded-md bg-sc-bg border border-sc-border max-h-72 overflow-y-auto">
          {isDiffTool
            ? <DiffView text={diffText} />
            : <pre className="text-[11px] text-sc-muted font-mono whitespace-pre-wrap">{entry.detail}</pre>}
        </div>
      )}
    </div>
  )
}

function CheckpointsPanel({ sessionId, running }: { sessionId: string; running: boolean }) {
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({
    queryKey: ["code-checkpoints", sessionId],
    queryFn: () => apiFetch<{ checkpoints: Checkpoint[] }>(`/v1/code/sessions/${sessionId}/checkpoints`),
  })
  const rewind = useMutation({
    mutationFn: (checkpointId: string) => apiFetch<{ restored: number }>(`/v1/code/sessions/${sessionId}/rewind`, { method: "POST", body: JSON.stringify({ checkpoint_id: checkpointId }) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["code-checkpoints", sessionId] })
      qc.invalidateQueries({ queryKey: ["code-session", sessionId] })
      qc.invalidateQueries({ queryKey: ["code-files", sessionId] })
    },
  })
  const checkpoints = data?.checkpoints ?? []
  return (
    <div className="border-b border-sc-border bg-sc-bg-raised px-3.5 py-3 shrink-0">
      <div className="text-[10px] uppercase tracking-wide text-sc-dim mb-1.5">Checkpoints: rewind undoes that change and everything after it</div>
      {isLoading && <div className="flex items-center gap-1.5 text-[11px] text-sc-muted"><Loader2 size={11} className="animate-spin" /> Loading…</div>}
      {!isLoading && checkpoints.length === 0 && <p className="text-[11px] text-sc-dim">No checkpoints yet. One is saved automatically before every file change.</p>}
      <div className="space-y-1 max-h-44 overflow-y-auto">
        {checkpoints.map((checkpoint) => (
          <div key={checkpoint.id} className="flex items-center gap-2 text-[11px] rounded-md border border-sc-border bg-sc-surface px-2 py-1.5">
            <Pencil size={11} className="text-sc-accent shrink-0" />
            <span className="text-sc-text truncate">{checkpoint.label}</span>
            <span className="text-sc-meta tabular-nums ml-auto shrink-0 hidden sm:inline">{new Date(checkpoint.created_at).toLocaleTimeString()}</span>
            <button onClick={() => rewind.mutate(checkpoint.id)} disabled={running || rewind.isPending}
              title="Restore the workspace to before this change"
              className="flex items-center gap-1 px-1.5 py-1 rounded border border-sc-border text-sc-muted hover:text-white hover:border-sc-accent disabled:opacity-40 shrink-0 min-h-[26px]">
              {rewind.isPending ? <Loader2 size={10} className="animate-spin" /> : <RotateCcw size={10} />} Rewind
            </button>
          </div>
        ))}
      </div>
      {rewind.isError && <p className="text-[11px] text-sc-error mt-1.5">{(rewind.error as Error).message}</p>}
    </div>
  )
}

function ModelSelect({ value, onChange, disabled }: { value: string | null; onChange: (model: string | null) => void; disabled: boolean }) {
  const { data } = useQuery({
    queryKey: ["models-plain"],
    queryFn: () => apiFetch<{ models: { name: string; enabled: boolean; favorited: boolean }[] }>("/v1/models"),
    staleTime: 5 * 60_000,
  })
  const models = (data?.models ?? []).filter((model) => model.enabled)
  return (
    <select value={value ?? ""} onChange={(event) => onChange(event.target.value || null)} disabled={disabled}
      title="Model used for this session"
      className="bg-sc-elevated border border-sc-border rounded-md px-1.5 py-1 text-[11px] text-sc-muted focus:outline-none focus:border-sc-accent max-w-[130px] disabled:opacity-50">
      <option value="">Auto model</option>
      {models.map((model) => <option key={model.name} value={model.name}>{model.name}</option>)}
    </select>
  )
}

/* -------------------------------- page -------------------------------- */

export default function Code() {
  const qc = useQueryClient()
  const isMobile = useIsMobile()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [input, setInput] = useState("")
  const [showNew, setShowNew] = useState(false)
  const [showCheckpoints, setShowCheckpoints] = useState(false)
  const [showFiles, setShowFiles] = useState(true)          // desktop right panel
  const [filesOverlay, setFilesOverlay] = useState(false)    // mobile full-screen files
  const [viewingFile, setViewingFile] = useState<string | null>(null)
  const [newWorkspace, setNewWorkspace] = useState("")
  const [renaming, setRenaming] = useState(false)
  const [titleDraft, setTitleDraft] = useState("")
  const [attached, setAttached] = useState<string[]>([])
  const [attachBusy, setAttachBusy] = useState(false)
  const [showExplainer, setShowExplainer] = useState(() => localStorage.getItem(EXPLAINER_KEY) !== "1")
  const bottomRef = useRef<HTMLDivElement>(null)
  const attachRef = useRef<HTMLInputElement>(null)

  const { data: listData } = useQuery({
    queryKey: ["code-sessions"],
    queryFn: () => apiFetch<{ sessions: SessionListItem[] }>("/v1/code/sessions"),
    refetchInterval: 6000,
  })
  const sessions = listData?.sessions ?? []

  const { data: detail } = useQuery({
    queryKey: ["code-session", selectedId],
    queryFn: () => apiFetch<{ session: Session }>(`/v1/code/sessions/${selectedId}`),
    enabled: !!selectedId,
    refetchInterval: (q) => ((q.state.data as { session?: Session } | undefined)?.session?.status === "running" ? 1500 : false),
  })
  const session = detail?.session
  const running = session?.status === "running"

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }) }, [session?.messages?.length, running])
  useEffect(() => { setShowCheckpoints(false); setFilesOverlay(false); setViewingFile(null); setRenaming(false); setAttached([]) }, [selectedId])

  const create = useMutation({
    mutationFn: () => apiFetch<{ id: string }>("/v1/code/sessions", { method: "POST", body: JSON.stringify({ workspace: newWorkspace.trim() || undefined }) }),
    onSuccess: (result) => { setSelectedId(result.id); setShowNew(false); setNewWorkspace(""); qc.invalidateQueries({ queryKey: ["code-sessions"] }) },
  })
  const send = useMutation({
    mutationFn: (content: string) => apiFetch(`/v1/code/sessions/${selectedId}/message`, { method: "POST", body: JSON.stringify({ content }) }),
    onSuccess: () => { setInput(""); setAttached([]); qc.invalidateQueries({ queryKey: ["code-session", selectedId] }); qc.invalidateQueries({ queryKey: ["code-sessions"] }) },
  })
  const del = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/code/sessions/${id}`, { method: "DELETE" }),
    onSuccess: (_result, id) => { if (selectedId === id) setSelectedId(null); qc.invalidateQueries({ queryKey: ["code-sessions"] }) },
  })
  const patch = useMutation({
    mutationFn: (body: { title?: string; model?: string | null }) => apiFetch(`/v1/code/sessions/${selectedId}`, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: () => { setRenaming(false); qc.invalidateQueries({ queryKey: ["code-session", selectedId] }); qc.invalidateQueries({ queryKey: ["code-sessions"] }) },
  })

  const canSend = !!selectedId && input.trim().length > 0 && !running && !send.isPending

  function sendNow() {
    if (!canSend) return
    const text = attached.length
      ? `(I attached to the workspace root: ${attached.join(", ")})\n\n${input.trim()}`
      : input.trim()
    send.mutate(text)
  }

  async function attachFiles(files: FileList) {
    if (!selectedId) return
    setAttachBusy(true)
    const names: string[] = []
    for (const file of Array.from(files)) {
      try { const result = await uploadToWorkspace(selectedId, file); names.push(result.path) } catch { /* per-file failure shows via missing chip */ }
    }
    setAttachBusy(false)
    setAttached((prev) => [...prev, ...names])
    qc.invalidateQueries({ queryKey: ["code-files", selectedId] })
  }

  function dismissExplainer() {
    localStorage.setItem(EXPLAINER_KEY, "1")
    setShowExplainer(false)
  }

  /* ------------------------------ sessions rail ------------------------------ */

  const sessionsRail = (
    <div className={`flex flex-col min-h-0 ${isMobile ? "flex-1" : "w-64 shrink-0"}`}>
      <div className="flex items-center justify-between mb-2 shrink-0">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-sc-dim">Sessions</h2>
        <button onClick={() => setShowNew((value) => !value)}
          className="flex items-center gap-1 text-xs text-sc-accent hover:underline min-h-[32px] px-1"><Plus size={13} /> New</button>
      </div>
      {showNew && (
        <div className="rounded-lg border border-sc-border bg-sc-bg-raised p-2.5 space-y-2 mb-2 shrink-0">
          <input value={newWorkspace} onChange={(event) => setNewWorkspace(event.target.value)}
            placeholder="Folder name (new or existing, optional)"
            className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-2 text-[16px] md:text-xs text-sc-text-bright focus:outline-none focus:border-sc-accent" />
          <button onClick={() => create.mutate()} disabled={create.isPending}
            className="w-full py-2 rounded-md bg-sc-accent text-white text-xs font-medium hover:bg-sc-accent-hover disabled:opacity-50">
            {create.isPending ? "Creating…" : "Create session"}
          </button>
          {create.isError && <p className="text-[11px] text-sc-error">{(create.error as Error).message}</p>}
        </div>
      )}
      <div className="flex-1 overflow-y-auto space-y-2 min-h-0">
        {sessions.length === 0 && !showNew && <p className="text-xs text-sc-dim">No sessions yet. Create one to start.</p>}
        {sessions.map((sessionItem) => (
          <div key={sessionItem.id}
            className={`group rounded-lg border p-3 cursor-pointer transition ${selectedId === sessionItem.id ? "border-sc-accent bg-sc-surface" : "border-sc-border bg-sc-bg-raised hover:border-sc-border-strong"}`}
            onClick={() => setSelectedId(sessionItem.id)}>
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-white line-clamp-2">{sessionItem.title}</div>
                <div className="flex items-center gap-1.5 mt-1 text-[10px] text-sc-dim">
                  {sessionItem.status === "running" && <Loader2 size={10} className="animate-spin text-sc-accent" />}
                  {sessionItem.status === "error" && <span className="w-1.5 h-1.5 rounded-full bg-red-400" />}
                  <span className="font-mono truncate">{sessionItem.workspace}</span>
                  <span className="ml-auto shrink-0 tabular-nums">{sessionItem.message_count}</span>
                </div>
              </div>
              <button onClick={(event) => { event.stopPropagation(); del.mutate(sessionItem.id) }} title="Delete session (files are kept)"
                className={`${isMobile ? "" : "opacity-0 group-hover:opacity-100"} p-1.5 rounded text-sc-dim hover:text-sc-error min-h-[30px]`}><Trash2 size={13} /></button>
            </div>
          </div>
        ))}
      </div>
    </div>
  )

  /* ------------------------------ chat pane ------------------------------ */

  const chatPane = session && (
    <div className="flex flex-col flex-1 min-w-0 min-h-0 rounded-xl border border-sc-border bg-sc-surface overflow-hidden">
      {/* Header */}
      <div className="px-3 md:px-4 py-2 border-b border-sc-border flex items-center gap-1.5 shrink-0">
        {isMobile && (
          <button onClick={() => setSelectedId(null)} className="p-1.5 -ml-1 rounded text-sc-muted hover:text-white shrink-0" title="Back to sessions">
            <ChevronLeft size={17} />
          </button>
        )}
        {renaming ? (
          <span className="flex items-center gap-1 flex-1 min-w-0">
            <input value={titleDraft} onChange={(event) => setTitleDraft(event.target.value)} autoFocus
              onKeyDown={(event) => { if (event.key === "Enter" && titleDraft.trim()) patch.mutate({ title: titleDraft.trim() }); if (event.key === "Escape") setRenaming(false) }}
              className="flex-1 min-w-0 bg-sc-elevated border border-sc-border-strong rounded px-2 py-1 text-[16px] md:text-sm text-sc-text-bright focus:outline-none focus:border-sc-accent" />
            <button onClick={() => titleDraft.trim() && patch.mutate({ title: titleDraft.trim() })} className="p-1.5 rounded text-sc-accent" title="Save name"><Check size={14} /></button>
          </span>
        ) : (
          <button onClick={() => { setTitleDraft(session.title); setRenaming(true) }} title="Rename session"
            className="flex flex-1 items-center gap-1.5 min-w-0 text-left group/title">
            <span className="text-sm font-medium text-white truncate">{session.title}</span>
            <Pencil size={11} className="text-sc-dim opacity-0 group-hover/title:opacity-100 shrink-0" />
          </button>
        )}
        <div className="ml-auto flex items-center gap-1 shrink-0">
          {!isMobile && <span className="text-[10px] text-sc-dim font-mono mr-1 hidden lg:inline">/workspace/{session.workspace}</span>}
          <ModelSelect value={session.model} onChange={(model) => patch.mutate({ model })} disabled={running} />
          <button onClick={() => setShowCheckpoints((value) => !value)} title="Checkpoints and rewind"
            className={`flex items-center gap-1 text-[11px] px-2 py-1.5 rounded-md border min-h-[30px] ${showCheckpoints ? "border-sc-accent text-sc-accent" : "border-sc-border text-sc-muted hover:text-white"}`}>
            <History size={12} /> <span className="hidden sm:inline">Checkpoints</span>
          </button>
          <button onClick={() => (isMobile ? setFilesOverlay(true) : setShowFiles((value) => !value))} title="Workspace files"
            className={`flex items-center gap-1 text-[11px] px-2 py-1.5 rounded-md border min-h-[30px] ${(!isMobile && showFiles) ? "border-sc-accent text-sc-accent" : "border-sc-border text-sc-muted hover:text-white"}`}>
            <Folder size={12} /> <span className="hidden sm:inline">Files</span>
          </button>
        </div>
      </div>
      {showCheckpoints && <CheckpointsPanel sessionId={session.id} running={!!running} />}

      {/* Transcript */}
      <div className="flex-1 min-h-0 overflow-y-auto p-3 md:p-4 space-y-3">
        {(session.messages ?? []).length === 0 && (
          <p className="text-sm text-sc-dim">Describe what you want built. The assistant will plan, write the code, run it, and report back. Attach files with the paperclip; watch the project take shape in Files.</p>
        )}
        {(session.messages ?? []).map((message, messageIndex) => {
          if (message.role === "user") {
            return <div key={messageIndex} className="ml-auto max-w-[85%] w-fit rounded-xl rounded-br-sm bg-sc-accent/15 border border-sc-accent/25 px-3.5 py-2 text-sm text-sc-text-bright whitespace-pre-wrap">{message.content}</div>
          }
          if (message.role === "step") return <StepChip key={messageIndex} entry={message} />
          return (
            <div key={messageIndex} className="max-w-[92%] rounded-xl rounded-bl-sm bg-sc-bg-raised border border-sc-border px-4 py-2.5">
              <div className="prose-sm text-sm text-sc-text [&_h1]:text-base [&_h1]:font-semibold [&_h2]:text-sm [&_h2]:font-semibold [&_h1]:text-white [&_h2]:text-white [&_p]:my-1.5 [&_ul]:my-1.5 [&_ul]:pl-5 [&_ul]:list-disc [&_ol]:pl-5 [&_ol]:list-decimal [&_code]:text-sc-accent [&_code]:text-[12px] [&_pre]:bg-sc-bg [&_pre]:p-2 [&_pre]:rounded [&_pre]:overflow-x-auto [&_pre]:text-[12px]">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown>
              </div>
            </div>
          )
        })}
        {running && (
          <div className="flex items-center gap-2 text-xs text-sc-muted"><Loader2 size={13} className="animate-spin text-sc-accent" /> Working, every step appears above as it happens…</div>
        )}
        {session.status === "error" && session.error && (
          <div className="rounded-md border border-sc-error/40 bg-sc-error/10 px-3 py-2 text-xs text-sc-error">{session.error}</div>
        )}
        <div ref={bottomRef} />
      </div>

      {/* Composer */}
      <div className="border-t border-sc-border p-2.5 md:p-3 shrink-0" style={isMobile ? { paddingBottom: "max(env(safe-area-inset-bottom), 10px)" } : undefined}>
        {attached.length > 0 && (
          <div className="flex flex-wrap gap-1.5 mb-2">
            {attached.map((name) => (
              <span key={name} className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-md border border-sc-accent/30 bg-sc-accent/10 text-sc-text">
                <Paperclip size={10} className="text-sc-accent" /> {name}
                <button onClick={() => setAttached((prev) => prev.filter((existing) => existing !== name))} className="text-sc-dim hover:text-white"><X size={10} /></button>
              </span>
            ))}
          </div>
        )}
        <div className="flex items-end gap-1.5">
          <button onClick={() => attachRef.current?.click()} disabled={attachBusy || !selectedId} title="Attach files to the workspace"
            className="p-2.5 rounded-lg border border-sc-border text-sc-muted hover:text-white hover:border-sc-accent disabled:opacity-50 shrink-0 min-h-[40px]">
            {attachBusy ? <Loader2 size={15} className="animate-spin" /> : <Paperclip size={15} />}
          </button>
          <input ref={attachRef} type="file" multiple className="hidden"
            onChange={(event) => { if (event.target.files?.length) void attachFiles(event.target.files); event.target.value = "" }} />
          <textarea value={input} onChange={(event) => setInput(event.target.value)} rows={isMobile ? 1 : 2}
            onKeyDown={(event) => {
              if (!isMobile && event.key === "Enter" && !event.shiftKey) { event.preventDefault(); sendNow() }
            }}
            placeholder={running ? "The assistant is working…" : "What should it build or fix?"}
            disabled={!!running}
            className="flex-1 bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-[16px] md:text-sm text-sc-text-bright focus:outline-none focus:ring-1 focus:ring-sc-accent resize-none disabled:opacity-60" />
          <button onClick={sendNow} disabled={!canSend}
            className="flex items-center gap-1.5 px-3.5 py-2.5 rounded-lg text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50 shrink-0 min-h-[40px]">
            {send.isPending || running ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
          </button>
        </div>
        {send.isError && <p className="text-xs text-sc-error mt-1.5">{(send.error as Error).message}</p>}
      </div>
    </div>
  )

  /* ------------------------------ layout ------------------------------ */

  return (
    <div className="flex flex-col h-[calc(100dvh-7rem)] min-h-[24rem]">
      {(!isMobile || !selectedId) && (
        <div className="flex items-center gap-2 mb-3 shrink-0">
          <h1 className="text-2xl font-bold text-white flex items-center gap-2"><Code2 size={22} className="text-sc-accent" /> Code</h1>
          <button onClick={() => (showExplainer ? dismissExplainer() : setShowExplainer(true))}
            className={`p-1.5 rounded-md border min-h-[30px] ${showExplainer ? "border-sc-accent text-sc-accent" : "border-sc-border text-sc-dim hover:text-white"}`}
            title="How this works">
            <Info size={13} />
          </button>
        </div>
      )}
      {showExplainer && (!isMobile || !selectedId) && <ExplainerCard onDismiss={dismissExplainer} />}

      <div className="flex flex-1 min-h-0 gap-4">
        {(!isMobile || !selectedId) && sessionsRail}
        {!isMobile && !session && (
          <div className="flex-1 text-sm text-sc-dim rounded-xl border border-dashed border-sc-border p-8 flex items-center justify-center text-center">
            Pick a session or create a new one, then tell the assistant what to build.
          </div>
        )}
        {(!isMobile || selectedId) && chatPane}
        {!isMobile && session && showFiles && (
          <div className="w-72 xl:w-80 shrink-0 min-h-0">
            <FileExplorer sessionId={session.id} running={!!running} onOpenFile={setViewingFile} onClose={() => setShowFiles(false)} />
          </div>
        )}
      </div>

      {/* Mobile: files as a full-screen overlay (portaled past the glass panel) */}
      {isMobile && filesOverlay && session && createPortal(
        <div className="fixed inset-0 z-40 bg-sc-bg flex flex-col" style={{ paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
          <div className="flex-1 min-h-0 p-3">
            <FileExplorer sessionId={session.id} running={!!running} onOpenFile={setViewingFile} onClose={() => setFilesOverlay(false)} />
          </div>
        </div>,
        document.body,
      )}

      {viewingFile && session && (
        <FileViewer sessionId={session.id} path={viewingFile} onClose={() => setViewingFile(null)} />
      )}
    </div>
  )
}
