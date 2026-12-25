/**
 * FileExplorer - the Code session's workspace tree (the "see your folders"
 * panel). Recursive tree with expand/collapse, live refresh while the agent
 * is working, drag-drop + button uploads, and click-to-open files.
 */
import { useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../../lib/api"
import { uploadToWorkspace, formatBytes } from "./upload"
import {
  ChevronDown, ChevronRight, File as FileIcon, FileCode, Folder, FolderOpen,
  Loader2, RefreshCw, Upload, X,
} from "../lucide"

export interface TreeNode {
  name: string
  path: string
  type: "file" | "dir"
  size?: number
  children?: TreeNode[]
}

const CODE_EXTENSIONS = new Set(["js", "jsx", "ts", "tsx", "mjs", "cjs", "py", "sh", "json", "css", "html", "htm", "xml", "md", "yaml", "yml", "sql", "go", "rs", "rb", "toml"])

function isCodeFile(name: string): boolean {
  return CODE_EXTENSIONS.has(name.split(".").pop()?.toLowerCase() ?? "")
}

function TreeRow({ node, depth, expanded, onToggle, onOpenFile }: {
  node: TreeNode
  depth: number
  expanded: Set<string>
  onToggle: (path: string) => void
  onOpenFile: (path: string) => void
}) {
  const isOpen = expanded.has(node.path)
  const pad = { paddingLeft: `${depth * 14 + 6}px` }
  if (node.type === "dir") {
    return (
      <>
        <button onClick={() => onToggle(node.path)} style={pad}
          className="w-full flex items-center gap-1.5 py-[5px] pr-2 rounded text-left text-[12px] text-sc-text hover:bg-sc-hover min-h-[30px]">
          {isOpen ? <ChevronDown size={12} className="shrink-0 text-sc-dim" /> : <ChevronRight size={12} className="shrink-0 text-sc-dim" />}
          {isOpen ? <FolderOpen size={13} className="shrink-0 text-sc-accent/80" /> : <Folder size={13} className="shrink-0 text-sc-accent/80" />}
          <span className="truncate">{node.name}</span>
          {(node.children?.length ?? 0) === 0 && <span className="text-[10px] text-sc-dim ml-auto shrink-0">empty</span>}
        </button>
        {isOpen && (node.children ?? []).map((child) => (
          <TreeRow key={child.path} node={child} depth={depth + 1} expanded={expanded} onToggle={onToggle} onOpenFile={onOpenFile} />
        ))}
      </>
    )
  }
  return (
    <button onClick={() => onOpenFile(node.path)} style={pad}
      className="w-full flex items-center gap-1.5 py-[5px] pr-2 rounded text-left text-[12px] text-sc-muted hover:text-sc-text hover:bg-sc-hover min-h-[30px]">
      <span className="w-3 shrink-0" />
      {isCodeFile(node.name)
        ? <FileCode size={13} className="shrink-0 text-sc-accent/70" />
        : <FileIcon size={13} className="shrink-0 text-sc-dim" />}
      <span className="truncate">{node.name}</span>
      <span className="text-[10px] text-sc-dim ml-auto shrink-0 tabular-nums">{formatBytes(node.size ?? 0)}</span>
    </button>
  )
}

export default function FileExplorer({ sessionId, running, onOpenFile, onClose }: {
  sessionId: string
  running: boolean
  onOpenFile: (path: string) => void
  onClose?: () => void
}) {
  const qc = useQueryClient()
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [dragging, setDragging] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const { data, isLoading, refetch, isRefetching } = useQuery({
    queryKey: ["code-files", sessionId],
    queryFn: () => apiFetch<{ tree: TreeNode[]; truncated: boolean }>(`/v1/code/sessions/${sessionId}/files`),
    refetchInterval: running ? 3500 : false,
  })

  const toggle = (path: string) => setExpanded((prev) => {
    const next = new Set(prev)
    if (next.has(path)) next.delete(path); else next.add(path)
    return next
  })

  async function uploadFiles(files: FileList | File[]) {
    setUploading(true)
    setNotice(null)
    let uploaded = 0
    let failed = 0
    for (const file of Array.from(files)) {
      try { await uploadToWorkspace(sessionId, file); uploaded++ } catch { failed++ }
    }
    setUploading(false)
    setNotice(failed ? `Uploaded ${uploaded}, ${failed} failed` : `Uploaded ${uploaded} file${uploaded === 1 ? "" : "s"}`)
    setTimeout(() => setNotice(null), 4000)
    qc.invalidateQueries({ queryKey: ["code-files", sessionId] })
  }

  const tree = data?.tree ?? []

  return (
    <div
      className={`flex flex-col h-full min-h-0 rounded-xl border bg-sc-surface overflow-hidden transition-colors ${dragging ? "border-sc-accent" : "border-sc-border"}`}
      onDragOver={(event) => { event.preventDefault(); setDragging(true) }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => { event.preventDefault(); setDragging(false); if (event.dataTransfer.files.length) void uploadFiles(event.dataTransfer.files) }}
    >
      <div className="flex items-center gap-1.5 px-3 py-2 border-b border-sc-border shrink-0">
        <Folder size={13} className="text-sc-accent" />
        <span className="text-xs font-semibold text-white">Files</span>
        <div className="ml-auto flex items-center gap-0.5">
          <button onClick={() => inputRef.current?.click()} disabled={uploading} title="Upload files into the workspace"
            className="p-1.5 rounded text-sc-muted hover:text-white hover:bg-sc-hover disabled:opacity-50">
            {uploading ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
          </button>
          <button onClick={() => refetch()} title="Refresh"
            className="p-1.5 rounded text-sc-muted hover:text-white hover:bg-sc-hover">
            <RefreshCw size={13} className={isRefetching ? "animate-spin" : ""} />
          </button>
          {onClose && (
            <button onClick={onClose} title="Close" className="p-1.5 rounded text-sc-muted hover:text-white hover:bg-sc-hover">
              <X size={14} />
            </button>
          )}
        </div>
      </div>
      <input ref={inputRef} type="file" multiple className="hidden"
        onChange={(event) => { if (event.target.files?.length) void uploadFiles(event.target.files); event.target.value = "" }} />

      <div className="flex-1 overflow-y-auto p-1.5">
        {isLoading && <div className="flex items-center gap-1.5 text-[11px] text-sc-muted p-2"><Loader2 size={11} className="animate-spin" /> Loading…</div>}
        {!isLoading && tree.length === 0 && (
          <p className="text-[11px] text-sc-dim p-2 leading-relaxed">
            No files yet. Ask the assistant to build something, or drop files here to attach them.
          </p>
        )}
        {tree.map((node) => (
          <TreeRow key={node.path} node={node} depth={0} expanded={expanded} onToggle={toggle} onOpenFile={onOpenFile} />
        ))}
        {data?.truncated && <p className="text-[10px] text-sc-dim p-2">Large workspace: listing truncated.</p>}
      </div>

      {(notice || dragging) && (
        <div className="px-3 py-1.5 border-t border-sc-border text-[11px] text-sc-accent shrink-0">
          {dragging ? "Drop to upload into the workspace" : notice}
        </div>
      )}
    </div>
  )
}
