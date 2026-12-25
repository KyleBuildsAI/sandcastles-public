/**
 * DocumentEditor - lightweight Word-style rich text editor.
 *
 * Backing storage: HTML in artifact.content. Edits use a contentEditable
 * div + document.execCommand for the formatting toolbar (bold / italic /
 * underline / lists / headings). execCommand is technically deprecated
 * but still ships in every evergreen browser and keeps the editor at
 * ~100 lines instead of pulling in a 200KB Tiptap or Slate runtime.
 *
 * The Title field is its own input (not part of contentEditable) so the
 * artifact title stays canonical.
 *
 * Autosave: hook fires after 900ms of quiet. Manual Save button also
 * flushes immediately.
 *
 * Known limits:
 *   - No table editing (use a Spreadsheet artifact for that).
 *   - No image uploads inline (paste of base64 images works but isn't
 *     a great experience; deferred).
 *   - Pasted HTML keeps its formatting; we don't sanitize aggressively.
 */
import { useEffect, useRef, useState } from "react"
import {
  Bold, Italic, Underline, List, ListOrdered, Heading1, Heading2, Heading3,
  Undo, Redo, Type, Save,
} from "../../components/lucide"
import { useArtifactAutosave } from "./useArtifactAutosave"
import { SaveBadge } from "./SaveBadge"
import type { Artifact } from "../CanvasSidePanel"

export function DocumentEditor({ artifact, onArtifactChange }: {
  artifact: Artifact
  onArtifactChange?: (patch: Partial<Artifact>) => void
}) {
  const [title, setTitle] = useState(artifact.title)
  const editorRef = useRef<HTMLDivElement>(null)
  const { status, lastSavedAt, errorMsg, markDirty, saveNow } = useArtifactAutosave(artifact.id)

  // Initial mount: hydrate the contentEditable from artifact.content.
  // Subsequent renders avoid blowing away cursor position by NOT
  // re-syncing on every artifact update.
  useEffect(() => {
    if (editorRef.current && artifact.content != null) {
      editorRef.current.innerHTML = artifact.content
    }
  }, [artifact.id])

  const exec = (cmd: string, value?: string) => {
    document.execCommand(cmd, false, value)
    editorRef.current?.focus()
    if (editorRef.current) {
      markDirty({ content: editorRef.current.innerHTML })
    }
  }

  const onInput = () => {
    if (editorRef.current) markDirty({ content: editorRef.current.innerHTML })
  }

  const onTitleChange = (v: string) => {
    setTitle(v)
    markDirty({ title: v })
    onArtifactChange?.({ title: v })
  }

  return (
    <div className="flex flex-col h-full bg-sc-bg">
      {/* Toolbar */}
      <div className="shrink-0 flex items-center gap-0.5 px-2 py-1.5 border-b border-sc-border bg-sc-surface/40 overflow-x-auto">
        <ToolBtn icon={<Undo size={14} />} title="Undo (Ctrl+Z)" onClick={() => exec("undo")} />
        <ToolBtn icon={<Redo size={14} />} title="Redo (Ctrl+Shift+Z)" onClick={() => exec("redo")} />
        <Sep />
        <ToolBtn icon={<Heading1 size={14} />} title="Heading 1" onClick={() => exec("formatBlock", "h1")} />
        <ToolBtn icon={<Heading2 size={14} />} title="Heading 2" onClick={() => exec("formatBlock", "h2")} />
        <ToolBtn icon={<Heading3 size={14} />} title="Heading 3" onClick={() => exec("formatBlock", "h3")} />
        <ToolBtn icon={<Type size={14} />} title="Paragraph" onClick={() => exec("formatBlock", "p")} />
        <Sep />
        <ToolBtn icon={<Bold size={14} />} title="Bold (Ctrl+B)" onClick={() => exec("bold")} />
        <ToolBtn icon={<Italic size={14} />} title="Italic (Ctrl+I)" onClick={() => exec("italic")} />
        <ToolBtn icon={<Underline size={14} />} title="Underline (Ctrl+U)" onClick={() => exec("underline")} />
        <Sep />
        <ToolBtn icon={<List size={14} />} title="Bulleted list" onClick={() => exec("insertUnorderedList")} />
        <ToolBtn icon={<ListOrdered size={14} />} title="Numbered list" onClick={() => exec("insertOrderedList")} />
        <div className="ml-auto flex items-center gap-2 px-1">
          <SaveBadge status={status} lastSavedAt={lastSavedAt} errorMsg={errorMsg} />
          <button
            onClick={saveNow}
            className="text-[10px] px-2 py-1 rounded bg-sc-elevated text-sc-text hover:bg-sc-surface inline-flex items-center gap-1"
            title="Save now"
          ><Save size={11} /> Save</button>
        </div>
      </div>

      {/* Title */}
      <div className="shrink-0 px-6 pt-4 pb-1">
        <input
          value={title}
          onChange={(e) => onTitleChange(e.target.value)}
          placeholder="Untitled Document"
          className="w-full bg-transparent border-none outline-none text-2xl font-semibold text-sc-text placeholder:text-sc-dim"
        />
      </div>

      {/* Editable body */}
      <div
        ref={editorRef}
        contentEditable
        suppressContentEditableWarning
        onInput={onInput}
        className="flex-1 overflow-y-auto px-6 pb-8 text-sc-text leading-relaxed prose prose-invert max-w-none prose-sm focus:outline-none [&_h1]:text-2xl [&_h2]:text-xl [&_h3]:text-lg [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_h1]:mt-4 [&_h1]:mb-2 [&_h2]:mt-3 [&_h2]:mb-2 [&_h3]:mt-2 [&_h3]:mb-1 [&_p]:my-2 [&_ul]:list-disc [&_ul]:pl-6 [&_ol]:list-decimal [&_ol]:pl-6"
        spellCheck
      />
    </div>
  )
}

function ToolBtn({ icon, title, onClick }: { icon: React.ReactNode; title: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      title={title}
      className="p-1.5 rounded text-sc-muted hover:text-sc-text hover:bg-sc-surface transition-colors"
    >{icon}</button>
  )
}
function Sep() { return <span className="w-px h-4 bg-sc-border mx-1" /> }
