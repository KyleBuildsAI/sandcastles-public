import { useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { Plus, Trash2, ArrowRight, Pencil, Check, X, Download } from "../components/lucide"
import GettingStarted from "./GettingStarted"
import ContextSection from "../components/ContextSection"
import SandMdSection from "../components/settings/SandMdSection"
import CustomPromptSection from "../components/CustomPromptSection"

interface CoreItem { key: string; value: string; category: string }
interface Fact { id: string; subject: string; predicate: string; object: string; confidence: number; valid_from: string; valid_to: string | null; source_task_id?: string | null }
interface GraphData { nodes: Array<{ id: string; label: string }>; edges: Array<{ from: string; to: string; label: string }> }

export default function Memory() {
  const qc = useQueryClient()

  // Core memory. Budgets and other "settings" live on their own pages (e.g.
  // Cost), so hide that category here — this browser is for identity/preference
  // context, not app settings.
  const { data: coreData } = useQuery({ queryKey: ["core-memory"], queryFn: () => apiFetch<{ items: CoreItem[] }>("/v1/memory/core") })
  const coreItems = (coreData?.items ?? []).filter((i) => i.category !== "settings")
  const [newKey, setNewKey] = useState(""); const [newVal, setNewVal] = useState(""); const [showAdd, setShowAdd] = useState(false)
  const addCoreMut = useMutation({ mutationFn: (d: { key: string; value: string }) => apiFetch("/v1/memory/core", { method: "POST", body: JSON.stringify(d) }), onSuccess: () => { qc.invalidateQueries({ queryKey: ["core-memory"] }); setShowAdd(false); setNewKey(""); setNewVal("") } })
  const delCoreMut = useMutation({ mutationFn: (key: string) => apiFetch(`/v1/memory/core/${key}`, { method: "DELETE" }), onSuccess: () => qc.invalidateQueries({ queryKey: ["core-memory"] }) })
  // In-place edit: POST with the same key upserts (scanner + capacity checked
  // server-side), so editing reuses the add pipeline.
  const [editKey, setEditKey] = useState<string | null>(null); const [editVal, setEditVal] = useState("")
  const editCoreMut = useMutation({
    mutationFn: (d: { key: string; value: string }) => apiFetch("/v1/memory/core", { method: "POST", body: JSON.stringify(d) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["core-memory"] }); setEditKey(null) },
  })
  const exportMemory = async () => {
    const token = localStorage.getItem("sandcastles_token")
    const res = await fetch("/v1/memory/export.md", { headers: token ? { Authorization: `Bearer ${token}` } : {} })
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url; a.download = `sandcastles-memory-${new Date().toISOString().slice(0, 10)}.md`
    document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url)
  }

  // Facts
  const [factQ, setFactQ] = useState("")
  const [sourceTaskId, setSourceTaskId] = useState("")
  const { data: factsData } = useQuery({
    queryKey: ["facts", factQ, sourceTaskId],
    queryFn: () => {
      const params = new URLSearchParams()
      if (factQ) params.set("q", factQ)
      if (sourceTaskId) params.set("source_task_id", sourceTaskId)
      if (!factQ && !sourceTaskId) params.set("limit", "20")
      return apiFetch<{ facts: Fact[] }>(`/v1/facts?${params.toString()}`)
    },
  })
  const delFactMut = useMutation({ mutationFn: (id: string) => apiFetch(`/v1/facts/${id}`, { method: "DELETE" }), onSuccess: () => qc.invalidateQueries({ queryKey: ["facts"] }) })
  const delFactsByTaskMut = useMutation({
    mutationFn: (taskId: string) => apiFetch(`/v1/facts?source_task_id=${taskId}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["facts"] }),
  })

  // Graph
  const { data: graphData } = useQuery({ queryKey: ["graph"], queryFn: () => apiFetch<GraphData>("/v1/facts/graph") })

  return (
    <div className="max-w-4xl space-y-6">
      <h1 className="text-2xl font-bold text-white">Memory</h1>

      {/* Getting started - personalization form (moved here from its own category) */}
      <GettingStarted />

      {/* Core Memory */}
      <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-medium text-sc-muted">Core Memory (always in context)</h2>
          <div className="flex items-center gap-3">
            <button onClick={exportMemory} title="Download all memory (core + facts) as a markdown file" className="text-xs text-sc-muted hover:text-sc-text flex items-center gap-1"><Download size={12} /> Export</button>
            <button onClick={() => setShowAdd(!showAdd)} className="text-xs text-sc-accent hover:text-sc-accent-hover flex items-center gap-1"><Plus size={12} /> Add</button>
          </div>
        </div>
        {showAdd && (
          <div className="flex gap-2 mb-3">
            <input value={newKey} onChange={(e) => setNewKey(e.target.value)} placeholder="Key" className="flex-1 px-2 py-1 rounded bg-sc-bg border border-sc-border text-white text-xs" />
            <input value={newVal} onChange={(e) => setNewVal(e.target.value)} placeholder="Value" className="flex-1 px-2 py-1 rounded bg-sc-bg border border-sc-border text-white text-xs" />
            <button onClick={() => addCoreMut.mutate({ key: newKey, value: newVal })} disabled={!newKey || !newVal} className="px-3 py-1 rounded bg-sc-accent text-white text-xs disabled:opacity-50">Save</button>
          </div>
        )}
        <table className="w-full text-sm">
          <tbody>
            {coreItems.map((i) => (
              <tr key={i.key} className="border-t border-sc-border">
                <td className="py-1.5 text-sc-muted font-mono text-xs w-1/4 align-top">{i.key}</td>
                <td className="py-1.5 text-sc-text-bright text-xs">
                  {editKey === i.key ? (
                    <textarea value={editVal} onChange={(e) => setEditVal(e.target.value)} rows={2} autoFocus
                      className="w-full px-2 py-1 rounded bg-sc-bg border border-sc-accent/50 text-white text-xs resize-y focus:outline-none" />
                  ) : i.value}
                </td>
                <td className="py-1.5 text-sc-meta text-xs w-16 align-top">{i.category}</td>
                <td className="py-1.5 w-16 align-top">
                  {editKey === i.key ? (
                    <span className="flex gap-1">
                      <button onClick={() => editCoreMut.mutate({ key: i.key, value: editVal })} disabled={!editVal.trim() || editCoreMut.isPending} title="Save" className="text-emerald-400 hover:brightness-125 disabled:opacity-40"><Check size={13} /></button>
                      <button onClick={() => setEditKey(null)} title="Cancel" className="text-sc-meta hover:text-sc-text"><X size={13} /></button>
                    </span>
                  ) : (
                    <span className="flex gap-1">
                      <button onClick={() => { setEditKey(i.key); setEditVal(i.value) }} title="Edit" className="text-sc-meta hover:text-sc-text"><Pencil size={12} /></button>
                      <button onClick={() => delCoreMut.mutate(i.key)} title="Delete" className="text-sc-meta hover:text-red-400"><Trash2 size={12} /></button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {coreItems.length === 0 && <p className="text-xs text-sc-meta">No core memory items</p>}
      </div>

      {/* Facts Browser */}
      {/* Context injection (moved from Settings): what gets added to every
          assistant turn belongs with the rest of memory. */}
      <ContextSection />

      {/* SAND.md - the system-wide personality file (OpenClaw SOUL.md style):
          it is prepended to every chat prompt, so it belongs with memory. */}
      <SandMdSection />

      {/* Custom default instructions: stored in core memory
          (default_prompt_instructions) and included in every chat prompt. */}
      <CustomPromptSection />

      <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
        <h2 className="text-sm font-medium text-sc-muted mb-3">Facts</h2>
        <div className="flex gap-2 mb-3">
          <input value={factQ} onChange={(e) => setFactQ(e.target.value)} placeholder="Search facts..." className="flex-1 px-3 py-1.5 rounded bg-sc-bg border border-sc-border text-white text-xs focus:outline-none focus:ring-1 focus:ring-sc-accent" />
          <input value={sourceTaskId} onChange={(e) => setSourceTaskId(e.target.value)} placeholder="Filter by task ID..." className="w-44 px-2 py-1.5 rounded bg-sc-bg border border-sc-border text-white text-xs font-mono" />
        </div>
        {sourceTaskId && (
          <div className="flex items-center gap-2 mb-3 text-xs">
            <span className="text-sc-muted">
              Showing facts from task <a href={`/tasks/${sourceTaskId}`} className="text-sc-accent font-mono hover:underline">{sourceTaskId.slice(0, 8)}…</a>
            </span>
            <span className="text-sc-dim">({(factsData?.facts ?? []).length} facts)</span>
            <button onClick={() => setSourceTaskId("")} className="text-sc-dim hover:text-white ml-1">Clear filter</button>
            <button
              onClick={() => { if (confirm(`Delete all facts from task ${sourceTaskId.slice(0, 8)}…?`)) delFactsByTaskMut.mutate(sourceTaskId) }}
              disabled={delFactsByTaskMut.isPending}
              className="text-red-400 hover:text-red-300 ml-auto disabled:opacity-50"
            >
              Delete all from task
            </button>
          </div>
        )}
        <div className="space-y-1">
          {(factsData?.facts ?? []).map((f) => (
            <div key={f.id} className={`flex items-center justify-between text-xs p-1.5 rounded ${f.valid_to ? "opacity-40 line-through" : ""}`}>
              <span className="text-sc-text-secondary"><span className="text-sc-accent">{f.subject}</span> {f.predicate} <span className="text-green-400">{f.object}</span></span>
              <div className="flex items-center gap-2">
                {f.source_task_id && (
                  <button onClick={() => setSourceTaskId(f.source_task_id!)} className="text-[10px] text-sc-meta font-mono hover:text-sc-accent-hover" title="Filter facts from this task">
                    {f.source_task_id.slice(0, 8)}…
                  </button>
                )}
                <span className="text-sc-meta">{Number(f.confidence).toFixed(2)}</span>
                {!f.valid_to && <button onClick={() => delFactMut.mutate(f.id)} className="text-sc-meta hover:text-red-400"><Trash2 size={11} /></button>}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Knowledge Graph */}
      {graphData && graphData.edges.length > 0 && (
        <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
          <h2 className="text-sm font-medium text-sc-muted mb-3">Knowledge Graph ({graphData.nodes.length} nodes, {graphData.edges.length} edges)</h2>
          <div className="space-y-1">
            {graphData.edges.map((e, i) => (
              <div key={i} className="flex items-center gap-2 text-xs">
                <span className="text-sc-accent">{e.from}</span>
                <ArrowRight size={10} className="text-sc-meta" />
                <span className="text-sc-dim">{e.label}</span>
                <ArrowRight size={10} className="text-sc-meta" />
                <span className="text-green-400">{e.to}</span>
              </div>
            ))}
          </div>
        </div>
      )}

    </div>
  )
}
