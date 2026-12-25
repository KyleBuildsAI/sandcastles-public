import { useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { Power, Plus, X, ExternalLink } from "../components/lucide"

interface McpServer {
  id: string
  name: string
  description: string
  category: string
  transport: string
  install_command: string
  source_url: string | null
  enabled: boolean
  status: string
  created_at: string
}

interface CategoryCount { name: string; count: number }

const CATEGORIES = [
  "all", "productivity", "development", "communication", "data", "media",
  "smart-home", "notes", "search", "finance", "devops", "cloud", "ai", "utility",
]

const CATEGORY_COLORS: Record<string, string> = {
  productivity: "bg-sc-accent/20 text-sc-accent",
  development: "bg-green-500/20 text-green-400",
  communication: "bg-purple-500/20 text-purple-400",
  data: "bg-yellow-500/20 text-yellow-400",
  media: "bg-pink-500/20 text-pink-400",
  "smart-home": "bg-orange-500/20 text-orange-400",
  notes: "bg-sc-accent/20 text-sc-accent",
  search: "bg-cyan-500/20 text-cyan-400",
  finance: "bg-emerald-500/20 text-emerald-400",
  devops: "bg-red-500/20 text-red-400",
  cloud: "bg-sky-500/20 text-sky-400",
  ai: "bg-sc-accent/20 text-sc-accent",
  utility: "bg-sc-dim/20 text-sc-muted",
}

const TRANSPORT_BADGE: Record<string, string> = {
  stdio: "bg-sc-border-strong text-sc-text-secondary",
  sse: "bg-sc-accent text-sc-accent",
  http: "bg-green-700 text-green-200",
}

export default function MCP() {
  const qc = useQueryClient()
  const [category, setCategory] = useState("all")
  const [enabledOnly, setEnabledOnly] = useState(false)
  const [addOpen, setAddOpen] = useState(false)

  const params = new URLSearchParams()
  if (category !== "all") params.set("category", category)
  if (enabledOnly) params.set("enabled", "true")

  const { data, isLoading } = useQuery({
    queryKey: ["mcp-servers", category, enabledOnly],
    queryFn: () => apiFetch<{ servers: McpServer[] }>(`/v1/mcp?${params.toString()}`),
  })

  const { data: cats } = useQuery({
    queryKey: ["mcp-categories"],
    queryFn: () => apiFetch<{ categories: CategoryCount[] }>("/v1/mcp/categories"),
  })

  const toggleMut = useMutation({
    mutationFn: ({ id, enable }: { id: string; enable: boolean }) =>
      apiFetch(`/v1/mcp/${id}/${enable ? "enable" : "disable"}`, { method: "POST" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["mcp-servers"] })
      qc.invalidateQueries({ queryKey: ["mcp-categories"] })
    },
  })

  const servers = data?.servers ?? []
  const catCounts = new Map((cats?.categories ?? []).map((c) => [c.name, c.count]))

  return (
    <div className="max-w-6xl space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-white">MCP Servers</h1>
        <button
          onClick={() => setAddOpen(true)}
          className="flex items-center gap-1 px-3 py-1.5 rounded bg-sc-accent text-white text-sm hover:bg-sc-accent-hover"
        >
          <Plus size={14} /> Add Custom
        </button>
      </div>

      {/* Category tabs */}
      <div className="flex flex-wrap gap-1.5">
        {CATEGORIES.map((c) => {
          const count = c === "all" ? servers.length : (catCounts.get(c) ?? 0)
          const active = category === c
          return (
            <button
              key={c}
              onClick={() => setCategory(c)}
              className={`px-2.5 py-1 rounded-full text-xs transition-colors ${
                active ? "bg-sc-accent text-white" : "bg-sc-elevated text-sc-muted hover:bg-sc-border-strong"
              }`}
            >
              {c} {count > 0 ? `(${count})` : ""}
            </button>
          )
        })}
        <label className="flex items-center gap-1.5 text-xs text-sc-muted ml-2 cursor-pointer">
          <input type="checkbox" checked={enabledOnly} onChange={(e) => setEnabledOnly(e.target.checked)} className="w-3.5 h-3.5 accent-blue-600" />
          Enabled only
        </label>
      </div>

      {/* Server grid */}
      <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-3">
        {servers.map((s) => (
          <div key={s.id} className={`p-3 rounded-lg border bg-sc-surface ${s.enabled ? "border-sc-border-strong" : "border-sc-border opacity-70"}`}>
            <div className="flex items-start justify-between gap-2 mb-1.5">
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap mb-0.5">
                  <span className="text-sm font-semibold text-white truncate">{s.name}</span>
                  <span className={`text-[10px] px-1.5 py-0.5 rounded ${CATEGORY_COLORS[s.category] ?? CATEGORY_COLORS.utility}`}>{s.category}</span>
                  <span className={`text-[10px] px-1 py-0.5 rounded ${TRANSPORT_BADGE[s.transport] ?? TRANSPORT_BADGE.stdio}`}>{s.transport}</span>
                  {s.status && (
                    <span className={`text-[10px] px-1.5 py-0.5 rounded ${
                      /run|active|ready|ok|installed|connected/i.test(s.status) ? "bg-green-500/15 text-green-400"
                      : /error|fail/i.test(s.status) ? "bg-red-500/15 text-red-400"
                      : /install|pending|starting/i.test(s.status) ? "bg-amber-500/15 text-amber-400"
                      : "bg-sc-elevated text-sc-muted"
                    }`}>{s.status}</span>
                  )}
                </div>
                <p className="text-xs text-sc-muted line-clamp-2 mb-2">{s.description}</p>
              </div>
              <button
                onClick={() => toggleMut.mutate({ id: s.id, enable: !s.enabled })}
                disabled={toggleMut.isPending}
                aria-label={s.enabled ? "Disable server" : "Enable server"}
                title={s.enabled ? "Disable" : "Enable"}
                className={`p-1 rounded disabled:opacity-50 ${s.enabled ? "text-green-400 hover:text-green-300" : "text-sc-dim hover:text-green-400"}`}
              >
                <Power size={16} />
              </button>
            </div>
            <pre className="text-[10px] text-sc-dim font-mono bg-sc-bg rounded px-2 py-1 overflow-x-auto whitespace-pre-wrap break-all">{s.install_command}</pre>
            {s.source_url && (
              <a href={s.source_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[10px] text-sc-accent hover:underline mt-1.5">
                <ExternalLink size={10} /> Source
              </a>
            )}
          </div>
        ))}
        {servers.length === 0 && (
          <p className="text-sc-meta col-span-full text-center py-8">{isLoading ? "Loading MCP servers…" : "No MCP servers match the current filters."}</p>
        )}
      </div>

      {addOpen && <AddCustomDialog onClose={() => setAddOpen(false)} />}
    </div>
  )
}

function AddCustomDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient()
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [category, setCategory] = useState("utility")
  const [transport, setTransport] = useState("stdio")
  const [installCommand, setInstallCommand] = useState("")
  const [sourceUrl, setSourceUrl] = useState("")
  const [error, setError] = useState<string | null>(null)

  const createMut = useMutation({
    mutationFn: () => apiFetch("/v1/mcp", {
      method: "POST",
      body: JSON.stringify({ name, description, category, transport, install_command: installCommand, source_url: sourceUrl || undefined }),
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["mcp-servers"] })
      qc.invalidateQueries({ queryKey: ["mcp-categories"] })
      onClose()
    },
    onError: (err) => setError(err instanceof Error ? err.message : String(err)),
  })

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-lg w-full p-6" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-bold text-white">Add Custom MCP Server</h2>
          <button onClick={onClose} className="text-sc-dim hover:text-white"><X size={18} /></button>
        </div>
        <div className="space-y-3">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Server name" className="w-full px-3 py-2 rounded bg-sc-elevated border border-sc-border-strong text-sm text-sc-text-bright" />
          <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Description" className="w-full px-3 py-2 rounded bg-sc-elevated border border-sc-border-strong text-sm text-sc-text-bright" />
          <div className="grid grid-cols-2 gap-3">
            <select value={category} onChange={(e) => setCategory(e.target.value)} className="px-3 py-2 rounded bg-sc-elevated border border-sc-border-strong text-sm text-sc-text-bright">
              {CATEGORIES.filter((c) => c !== "all").map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <select value={transport} onChange={(e) => setTransport(e.target.value)} className="px-3 py-2 rounded bg-sc-elevated border border-sc-border-strong text-sm text-sc-text-bright">
              <option value="stdio">stdio</option>
              <option value="sse">sse</option>
              <option value="http">http</option>
            </select>
          </div>
          <input value={installCommand} onChange={(e) => setInstallCommand(e.target.value)} placeholder="Install command (e.g. npx -y @example/mcp)" className="w-full px-3 py-2 rounded bg-sc-elevated border border-sc-border-strong text-sm text-sc-text-bright font-mono" />
          <input value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder="Source URL (optional)" className="w-full px-3 py-2 rounded bg-sc-elevated border border-sc-border-strong text-sm text-sc-text-bright" />
          {error && <p className="text-xs text-red-400">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 mt-4">
          <button onClick={onClose} className="px-4 py-2 rounded text-sm text-sc-muted hover:text-white">Cancel</button>
          <button
            onClick={() => createMut.mutate()}
            disabled={createMut.isPending || !name || !description || !installCommand}
            className="px-4 py-2 rounded text-sm bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50"
          >
            {createMut.isPending ? "Adding..." : "Add Server"}
          </button>
        </div>
      </div>
    </div>
  )
}
