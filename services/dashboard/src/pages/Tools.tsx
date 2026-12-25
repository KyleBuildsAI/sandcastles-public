import { useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  Power, Search, Wrench, Mail, FileText, Clock, MapPin, Image as ImageIcon,
  Brain, Music, NotebookPen, Database, Table2, GraduationCap, Workflow, Send, Mic, Video, Globe, Blocks,
  Calendar, Code2, ScrollText,
  type LucideIcon,
} from "../components/lucide"

interface Tool { name: string; description: string; enabled: boolean }

/**
 * Give every tool a themed icon + accent so the grid reads at a glance instead
 * of being a wall of monospace names. Matched by name prefix/keyword, most
 * specific first; anything unmatched falls back to a generic wrench.
 */
type Visual = { Icon: LucideIcon; bg: string; fg: string }
const TOOL_VISUALS: Array<[RegExp, Visual]> = [
  [/^calendar_/,       { Icon: Calendar,      bg: "bg-sky-500/15",     fg: "text-sky-400" }],
  [/^code_/,           { Icon: Code2,         bg: "bg-green-500/15",   fg: "text-green-400" }],
  [/^doc_/,            { Icon: ScrollText,    bg: "bg-teal-500/15",    fg: "text-teal-400" }],
  [/^email_/,          { Icon: Mail,          bg: "bg-sky-500/15",     fg: "text-sky-400" }],
  [/^file_/,           { Icon: FileText,      bg: "bg-amber-500/15",   fg: "text-amber-400" }],
  [/datetime/,         { Icon: Clock,         bg: "bg-cyan-500/15",    fg: "text-cyan-400" }],
  [/location/,         { Icon: MapPin,        bg: "bg-rose-500/15",    fg: "text-rose-400" }],
  [/^image_/,          { Icon: ImageIcon,     bg: "bg-fuchsia-500/15", fg: "text-fuchsia-400" }],
  [/memory|recall/,    { Icon: Brain,         bg: "bg-violet-500/15",  fg: "text-violet-400" }],
  [/^music_/,          { Icon: Music,         bg: "bg-pink-500/15",    fg: "text-pink-400" }],
  [/^notes_/,          { Icon: NotebookPen,   bg: "bg-yellow-500/15",  fg: "text-yellow-400" }],
  [/postgres|_sql|query/, { Icon: Database,   bg: "bg-emerald-500/15", fg: "text-emerald-400" }],
  [/^sheet_/,          { Icon: Table2,        bg: "bg-green-500/15",   fg: "text-green-400" }],
  [/^skill_/,          { Icon: GraduationCap, bg: "bg-indigo-500/15",  fg: "text-indigo-400" }],
  [/^synthesizer_/,    { Icon: Workflow,      bg: "bg-orange-500/15",  fg: "text-orange-400" }],
  [/telegram/,         { Icon: Send,          bg: "bg-sky-500/15",     fg: "text-sky-400" }],
  [/transcribe|_audio/,{ Icon: Mic,           bg: "bg-teal-500/15",    fg: "text-teal-400" }],
  [/^video_/,          { Icon: Video,         bg: "bg-red-500/15",     fg: "text-red-400" }],
  [/^widget_/,         { Icon: Blocks,        bg: "bg-purple-500/15",  fg: "text-purple-400" }],
  [/web_search/,       { Icon: Search,        bg: "bg-blue-500/15",    fg: "text-blue-400" }],
  [/web|fetch/,        { Icon: Globe,         bg: "bg-blue-500/15",    fg: "text-blue-400" }],
]
function toolVisual(name: string): Visual {
  const n = name.toLowerCase()
  for (const [re, v] of TOOL_VISUALS) if (re.test(n)) return v
  return { Icon: Wrench, bg: "bg-slate-500/15", fg: "text-slate-400" }
}

// Group the flat tool grid by family so it reads at a glance instead of a wall of names.
const CATEGORY_ORDER = ["Calendar", "Code", "Communication", "Files", "Docs", "Media", "Data", "Memory", "Notes", "Skills", "Synthesizer", "Voice", "Video", "Web", "Widgets", "Utility", "Other"]
function toolCategory(name: string): string {
  const n = name.toLowerCase()
  if (/^calendar_/.test(n)) return "Calendar"
  if (/^code_/.test(n)) return "Code"
  if (/^email_|telegram/.test(n)) return "Communication"
  if (/^doc_/.test(n)) return "Docs"
  if (/^file_/.test(n)) return "Files"
  if (/^image_/.test(n)) return "Media"
  if (/postgres|_sql|query|^sheet_/.test(n)) return "Data"
  if (/memory|recall/.test(n)) return "Memory"
  if (/^notes_/.test(n)) return "Notes"
  if (/^skill_/.test(n)) return "Skills"
  if (/^synthesizer_/.test(n)) return "Synthesizer"
  if (/transcribe|_audio|^music_/.test(n)) return "Voice"
  if (/^video_/.test(n)) return "Video"
  if (/^widget_/.test(n)) return "Widgets"
  if (/web|fetch|datetime|location/.test(n)) return "Web"
  return "Other"
}

export default function Tools() {
  const qc = useQueryClient()
  const [showDisabled, setShowDisabled] = useState(false)
  const [search, setSearch] = useState("")
  const { data } = useQuery({ queryKey: ["tools"], queryFn: () => apiFetch<{ tools: Tool[] }>("/v1/tools") })

  const toggleMut = useMutation({
    mutationFn: (t: { name: string; enabled: boolean }) => apiFetch(`/v1/tools/${t.name}/${t.enabled ? "disable" : "enable"}`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["tools"] }),
  })

  const q = search.trim().toLowerCase()
  const tools = (data?.tools ?? [])
    .filter((t) => showDisabled || t.enabled)
    .filter((t) => !q || t.name.toLowerCase().includes(q) || (t.description ?? "").toLowerCase().includes(q))

  return (
    <div className="max-w-4xl space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-white">Tools</h1>
        <label className="flex items-center gap-2 text-sm text-sc-muted">
          <input type="checkbox" checked={showDisabled} onChange={(e) => setShowDisabled(e.target.checked)} className="rounded" />
          Show disabled
        </label>
      </div>

      <div className="relative">
        <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-sc-dim pointer-events-none" />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search tools by name or description…"
          aria-label="Search tools"
          className="w-full bg-sc-bg-raised border border-sc-border rounded-lg pl-9 pr-3 py-2 text-sm text-sc-text-bright placeholder:text-sc-dim focus:outline-none focus:border-sc-border-strong"
        />
      </div>

      {(() => {
        const groups: Record<string, Tool[]> = {}
        for (const t of tools) { const c = toolCategory(t.name); (groups[c] ??= []).push(t) }
        return CATEGORY_ORDER.filter((c) => groups[c]?.length).map((cat) => (
          <div key={cat} className="space-y-2">
            <div className="text-[11px] font-medium uppercase tracking-wide text-sc-dim">{cat} <span className="text-sc-meta">· {groups[cat].length}</span></div>
            <div className="grid md:grid-cols-3 gap-3">
              {groups[cat].map((t) => {
                const { Icon, bg, fg } = toolVisual(t.name)
                return (
                  <div key={t.name} className={`group p-3 rounded-lg border border-sc-border bg-sc-surface transition-colors hover:border-sc-border-strong ${!t.enabled ? "opacity-60" : ""}`}>
                    <div className="flex items-start gap-2.5">
                      <div className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${bg} ${fg} transition-transform group-hover:scale-105`}>
                        <Icon size={18} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-sm font-medium text-white truncate" title={t.name}>{t.name}</span>
                          <button
                            onClick={() => toggleMut.mutate(t)}
                            className={`p-1 rounded transition-colors shrink-0 ${t.enabled ? "text-green-400 hover:text-green-300" : "text-sc-meta hover:text-sc-muted"}`}
                            title={t.enabled ? "Disable" : "Enable"}
                          >
                            <Power size={14} />
                          </button>
                        </div>
                        <p className="text-xs text-sc-dim line-clamp-2 mt-0.5">{t.description}</p>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ))
      })()}
    </div>
  )
}
