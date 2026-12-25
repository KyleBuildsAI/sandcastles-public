/**
 * PlusMenu - the "+" action menu that lives in the chat composer.
 *
 * Sections, top to bottom:
 *   (a) Create in Canvas - New Document / Spreadsheet / Meeting Recorder /
 *       Generate Image. POST /v1/artifacts/from-action and open Canvas.
 *   (b) Tools - Improve prompt, Flow toggle.
 *   (c) Actions - the "call upon" controls (Folders, Agents, Connections,
 *       MCP, Assistants, Scheduled Tasks), each a named row with its own
 *       picker rather than a cramped icon cluster or a Navigate list.
 *   (d) Voice & audio - pinned at the very bottom.
 *
 * Workspace items disable when there's no active conversation (we need a
 * conversation_id to attach the artifact to); the server auto-creates one.
 */
import { useEffect, useRef, useState } from "react"
import {
  Plus, Mic, FileText, Table2,
  ChevronUp, Loader2, Image as ImageIcon, Wand2, Zap, Sparkles,
} from "../../components/lucide"
import { apiFetch } from "../../lib/api"

export interface PlusMenuAction {
  key: string
  label: string
  hint?: string
  /** The self-contained control (picker icon-button, or an action button). */
  control: React.ReactNode
}

export interface PlusMenuProps {
  conversationId: string | null
  projectId: string | null
  onCreatedArtifact: (artifactId: string, action: "new_document" | "new_spreadsheet" | "new_meeting", conversationId: string) => void
  /** Called after the system message is inserted so the chat can refetch. */
  onMessageInserted?: () => void
  /** Open the image-generation dialog. Owned by the parent because
   *  the resulting image needs to flow back through ChatShell to
   *  switch conversation + open Canvas. */
  onOpenImageGen?: () => void
  /** Tools relocated off the composer bar into this menu. */
  onImprovePrompt?: () => void
  flowOn?: boolean
  onToggleFlow?: () => void
  /** "Call upon" controls, rendered as named rows (Folders, Agents,
   *  Connections, MCP, Assistants, Scheduled Tasks). */
  actions?: PlusMenuAction[]
  /** Voice/audio settings popover, pinned at the very bottom. */
  voiceControl?: React.ReactNode
  disabled?: boolean
}

export function PlusMenu({ conversationId, projectId, onCreatedArtifact, onMessageInserted, onOpenImageGen, onImprovePrompt, flowOn, onToggleFlow, actions, voiceControl, disabled }: PlusMenuProps) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [skillNote, setSkillNote] = useState<string | null>(null)
  const ref = useRef<HTMLDivElement>(null)

  // Save-as-skill: turn this conversation's solved workflow into a reusable
  // skill draft. Lands in the Skills page review queue, never goes live raw.
  const saveAsSkill = async () => {
    if (!conversationId) return
    setBusy("skill"); setError(null); setSkillNote(null)
    try {
      const r = await apiFetch<{ name: string }>("/v1/skills/from-conversation", {
        method: "POST",
        body: JSON.stringify({ conversation_id: conversationId }),
      })
      setSkillNote(`Drafted "${r.name}". Review and approve it on the Skills page.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  useEffect(() => {
    if (!open) return
    const onClick = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false) }
    document.addEventListener("mousedown", onClick)
    document.addEventListener("keydown", onKey)
    return () => { document.removeEventListener("mousedown", onClick); document.removeEventListener("keydown", onKey) }
  }, [open])

  const createWorkspace = async (action: "new_document" | "new_spreadsheet" | "new_meeting") => {
    setBusy(action); setError(null)
    try {
      // Server auto-creates a conversation when conversationId is omitted,
      // so workspace items work on a brand-new chat.
      const r = await apiFetch<{ artifact: { id: string }; conversation_id: string }>("/v1/artifacts/from-action", {
        method: "POST",
        body: JSON.stringify({
          action,
          conversation_id: conversationId ?? undefined,
          project_id: projectId ?? undefined,
        }),
      })
      onCreatedArtifact(r.artifact.id, action, r.conversation_id)
      onMessageInserted?.()
      setOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  const workspace: Array<{ key: string; label: string; icon: React.ReactNode; onClick: () => void; disabled?: boolean; hint?: string }> = [
    { key: "doc", label: "New Document", icon: <FileText size={14} className="text-sky-400" />,
      onClick: () => createWorkspace("new_document"), hint: "Lightweight rich-text editor in Canvas" },
    { key: "sheet", label: "New Spreadsheet", icon: <Table2 size={14} className="text-emerald-400" />,
      onClick: () => createWorkspace("new_spreadsheet"), hint: "Grid with formulas in Canvas" },
    { key: "meeting", label: "Meeting Recorder", icon: <Mic size={14} className="text-rose-400" />,
      onClick: () => createWorkspace("new_meeting"), hint: "Record audio + transcript + AI notes" },
    { key: "image", label: "Generate Image", icon: <ImageIcon size={14} className="text-pink-400" />,
      onClick: () => { setOpen(false); onOpenImageGen?.() }, disabled: !onOpenImageGen,
      hint: "OpenAI gpt-image-1 or Gemini Nano Banana" },
  ]

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        title="Quick actions"
        className={`p-1.5 rounded-full transition-colors disabled:opacity-30 ${
          open ? "bg-sc-elevated text-sc-text" : "text-sc-muted hover:text-sc-text"
        }`}
      >
        {open ? <ChevronUp size={18} /> : <Plus size={18} />}
      </button>

      {open && (
        <div className="absolute bottom-full left-0 mb-2 z-30 w-64 rounded-xl border border-sc-border bg-sc-surface shadow-2xl p-1.5 max-h-[70vh] overflow-y-auto chat-thread-scroll">
          <div className="px-2 py-1 text-[10px] uppercase tracking-wide text-sc-dim">Create in Canvas</div>
          {workspace.map((it) => (
            <button
              key={it.key}
              onClick={it.onClick}
              disabled={it.disabled || busy !== null}
              title={it.disabled ? "Send a message first to start a conversation" : it.hint}
              className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs text-sc-text hover:bg-sc-elevated disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <span className="shrink-0">{it.icon}</span>
              <span className="flex-1 text-left">{it.label}</span>
              {busy === it.key.replace("doc", "new_document").replace("sheet", "new_spreadsheet").replace("meeting", "new_meeting") && (
                <Loader2 size={11} className="animate-spin text-sc-muted" />
              )}
            </button>
          ))}

          {(onImprovePrompt || onToggleFlow) && (
            <>
              <div className="px-2 py-1 mt-1 text-[10px] uppercase tracking-wide text-sc-dim border-t border-sc-border">Tools</div>
              {onImprovePrompt && (
                <button onClick={() => { setOpen(false); onImprovePrompt() }}
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs text-sc-text hover:bg-sc-elevated">
                  <Wand2 size={14} className="text-sc-muted shrink-0" />
                  <span className="flex-1 text-left">Improve prompt</span>
                </button>
              )}
              {onToggleFlow && (
                <button onClick={onToggleFlow}
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs text-sc-text hover:bg-sc-elevated">
                  <Zap size={14} className={`shrink-0 ${flowOn ? "text-sc-accent fill-sc-accent" : "text-sc-muted"}`} />
                  <span className="flex-1 text-left">Flow</span>
                  <span className={`text-[10px] ${flowOn ? "text-sc-accent" : "text-sc-dim"}`}>{flowOn ? "On" : "Off"}</span>
                </button>
              )}
              <button onClick={saveAsSkill} disabled={!conversationId || busy !== null}
                title={conversationId ? "Turn this conversation's solved workflow into a reusable skill draft (lands in the Skills review queue)" : "Open a conversation first"}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs text-sc-text hover:bg-sc-elevated disabled:opacity-50 disabled:cursor-not-allowed">
                <Sparkles size={14} className="text-amber-300 shrink-0" />
                <span className="flex-1 text-left">Save as skill</span>
                {busy === "skill" && <Loader2 size={11} className="animate-spin text-sc-muted" />}
              </button>
            </>
          )}

          {skillNote && (
            <div className="mt-1 px-2 py-1.5 text-[10px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded">
              {skillNote}
            </div>
          )}

          {actions && actions.length > 0 && (
            <>
              <div className="px-2 py-1 mt-1 text-[10px] uppercase tracking-wide text-sc-dim border-t border-sc-border">Actions</div>
              {actions.map((a) => (
                <div key={a.key} className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-sc-elevated" title={a.hint}>
                  <span className="shrink-0">{a.control}</span>
                  <span className="flex-1 text-left text-xs text-sc-text">{a.label}</span>
                </div>
              ))}
            </>
          )}

          {voiceControl && (
            <>
              <div className="px-2 py-1 mt-1 text-[10px] uppercase tracking-wide text-sc-dim border-t border-sc-border">Voice &amp; audio</div>
              <div className="flex items-center gap-2 px-2 py-1.5">
                <span className="shrink-0">{voiceControl}</span>
                <span className="flex-1 text-left text-xs text-sc-text">Voice settings &amp; read-aloud</span>
              </div>
            </>
          )}

          {error && (
            <div className="mt-1 px-2 py-1.5 text-[10px] text-red-300 bg-red-500/10 border border-red-500/30 rounded">
              {error}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
