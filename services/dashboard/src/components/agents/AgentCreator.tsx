/**
 * AgentCreator - the fun, front-and-center way for a user to build their own
 * agent. Two ways in: describe it in a sentence and let AI draft the whole
 * thing, or start blank / from a preset. Everything the AI drafts is editable,
 * so the user is always the author: name, look (icon + color), personality,
 * example goal, tools, and limits. Saving POSTs a real custom agent.
 */
import { useState } from "react"
import { createPortal } from "react-dom"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../../lib/api"
import { getSelectableModels } from "../../lib/model-selection"
import {
  AGENT_ICONS, AGENT_ICON_KEYS, AGENT_COLORS, AGENT_COLOR_KEYS, AgentAvatar,
} from "./agentLooks"
import { Loader2, Sparkles, X, Save, Shapes, Wand2, Bot } from "../lucide"

interface ModelRow { name: string; favorited?: boolean; enabled?: boolean; health_status?: string | null }

const ALL_TOOLS = ["web_search", "web_fetch", "code_execute", "shell_exec", "file_read", "file_write"]
const ASSISTANTS = [
  { id: "general", label: "Generalist" },
  { id: "researcher", label: "Researcher" },
  { id: "coder", label: "Coder" },
  { id: "writer", label: "Writer" },
]

// The shape a preset/template hands in so the creator opens pre-filled.
export interface CreatorSeed {
  idea?: string // pre-fills the "describe it" box (from the hero field)
  name?: string; description?: string; system_prompt?: string; goal_template?: string | null
  assistant_id?: string; tools?: string[]; max_iterations?: number; max_cost_usd?: number
  timeout_minutes?: number; config?: { icon?: string; color?: string }
  fromPresetName?: string
}

interface GenerateResponse {
  name: string; description: string; system_prompt: string; goal_template: string
  assistant_id: string; tools: string[]; icon: string; color: string
  max_iterations: number; max_cost_usd: number
}

export default function AgentCreator({ seed, onClose }: { seed?: CreatorSeed; onClose: () => void }) {
  const qc = useQueryClient()
  const { data: modelsData } = useQuery({
    queryKey: ["models-plain"],
    queryFn: () => apiFetch<{ models: ModelRow[] }>("/v1/models"),
    staleTime: 5 * 60_000,
  })
  const models = getSelectableModels(modelsData?.models ?? [], { excludeDisabled: true, excludeUnhealthy: true })

  const [idea, setIdea] = useState(seed?.idea ?? "")
  const [model, setModel] = useState("")
  const [name, setName] = useState(seed?.name ?? "")
  const [description, setDescription] = useState(seed?.description ?? "")
  const [systemPrompt, setSystemPrompt] = useState(seed?.system_prompt ?? "")
  const [goalTemplate, setGoalTemplate] = useState(seed?.goal_template ?? "")
  const [assistantId, setAssistantId] = useState(seed?.assistant_id ?? "general")
  const [tools, setTools] = useState<string[]>(seed?.tools ?? ["web_search", "web_fetch"])
  const [icon, setIcon] = useState(seed?.config?.icon ?? "bot")
  const [color, setColor] = useState(seed?.config?.color ?? "accent")
  const [maxSteps, setMaxSteps] = useState(seed?.max_iterations ?? 50)
  const [maxCost, setMaxCost] = useState(seed?.max_cost_usd ?? 5)
  const [timeout, setTimeoutMin] = useState(seed?.timeout_minutes ?? 120)
  const [error, setError] = useState<string | null>(null)

  const toggleTool = (t: string) => setTools((prev) => prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t])
  const surprise = () => {
    setIcon(AGENT_ICON_KEYS[Math.floor(Math.random() * AGENT_ICON_KEYS.length)])
    setColor(AGENT_COLOR_KEYS[Math.floor(Math.random() * AGENT_COLOR_KEYS.length)])
  }

  const generate = useMutation({
    mutationFn: () => apiFetch<GenerateResponse>("/v1/agents/generate", {
      method: "POST", body: JSON.stringify({ description: idea.trim(), model: model || undefined }),
    }),
    onSuccess: (draft) => {
      setName(draft.name); setDescription(draft.description); setSystemPrompt(draft.system_prompt)
      setGoalTemplate(draft.goal_template); setAssistantId(draft.assistant_id); setTools(draft.tools.length ? draft.tools : tools)
      setIcon(draft.icon); setColor(draft.color); setMaxSteps(draft.max_iterations); setMaxCost(draft.max_cost_usd)
      setError(null)
    },
    onError: (e) => setError((e as Error).message),
  })

  const save = useMutation({
    mutationFn: () => apiFetch<{ id: string; slug: string }>("/v1/agents", {
      method: "POST",
      body: JSON.stringify({
        name: name.trim(), description: description.trim() || null, system_prompt: systemPrompt.trim(),
        goal_template: goalTemplate.trim() || null, assistant_id: assistantId, model: model || null,
        max_iterations: maxSteps, max_cost_usd: maxCost, timeout_minutes: timeout,
        tools, config: { icon, color }, is_template: false,
      }),
    }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["agents"] }); onClose() },
    onError: (e) => setError((e as Error).message),
  })

  const canSave = name.trim().length > 0 && systemPrompt.trim().length > 0 && !save.isPending

  return createPortal(
    <div className="fixed inset-0 z-50 bg-black/70 flex items-start md:items-center justify-center md:p-4 overflow-y-auto" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong md:rounded-2xl w-full max-w-2xl my-0 md:my-8 min-h-full md:min-h-0"
        onClick={(e) => e.stopPropagation()} style={{ paddingBottom: "env(safe-area-inset-bottom)" }}>
        {/* Header with a live preview of the agent's look */}
        <div className="flex items-center gap-3 p-4 border-b border-sc-border sticky top-0 bg-sc-surface z-10 md:rounded-t-2xl">
          <AgentAvatar look={{ icon, color }} size={22} />
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-bold text-white truncate">{name.trim() || "Your new agent"}</h2>
            <p className="text-[11px] text-sc-dim">{seed?.fromPresetName ? `Starting from ${seed.fromPresetName}` : "Build it your way"}</p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded text-sc-dim hover:text-white shrink-0"><X size={18} /></button>
        </div>

        <div className="p-4 space-y-5">
          {/* AI describe-it box */}
          <div className="rounded-xl border border-sc-accent/25 bg-gradient-to-br from-sc-accent/[0.08] to-transparent p-3">
            <label className="flex items-center gap-1.5 text-xs font-semibold text-sc-accent mb-1.5"><Wand2 size={13} /> Describe it, I'll build it</label>
            <div className="flex flex-col sm:flex-row gap-2">
              <input value={idea} onChange={(e) => setIdea(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && idea.trim() && !generate.isPending) generate.mutate() }}
                placeholder="e.g. an agent that hunts for cheap flight deals and emails me"
                className="flex-1 bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-[16px] sm:text-sm text-sc-text-bright focus:outline-none focus:border-sc-accent" />
              <button onClick={() => generate.mutate()} disabled={!idea.trim() || generate.isPending}
                className="flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50 shrink-0">
                {generate.isPending ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />} Build
              </button>
            </div>
            {models.length > 0 && (
              <select value={model} onChange={(e) => setModel(e.target.value)}
                className="mt-2 bg-sc-elevated border border-sc-border rounded-md px-2 py-1 text-[11px] text-sc-muted focus:outline-none focus:border-sc-accent">
                <option value="">Auto model</option>
                {models.map((m) => <option key={m.name} value={m.name}>{m.name}</option>)}
              </select>
            )}
          </div>

          {/* Look: icon + color */}
          <div>
            <label className="text-xs font-semibold text-sc-dim uppercase tracking-wide">Look</label>
            <div className="flex items-center gap-2 mt-1.5 mb-2">
              <button onClick={surprise} className="flex items-center gap-1 text-[11px] px-2 py-1 rounded-md border border-sc-border text-sc-muted hover:text-white hover:border-sc-accent">
                <Shapes size={11} /> Surprise me
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5 mb-2.5">
              {AGENT_ICON_KEYS.map((key) => {
                const Icon = AGENT_ICONS[key]
                const active = icon === key
                return (
                  <button key={key} onClick={() => setIcon(key)} title={key}
                    className={`w-8 h-8 flex items-center justify-center rounded-lg border transition ${active ? `${AGENT_COLORS[color].tile} ${AGENT_COLORS[color].text}` : "border-sc-border text-sc-dim hover:text-sc-text hover:border-sc-border-strong"}`}>
                    <Icon size={16} />
                  </button>
                )
              })}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {AGENT_COLOR_KEYS.map((key) => (
                <button key={key} onClick={() => setColor(key)} title={key}
                  className={`w-6 h-6 rounded-full border-2 ${AGENT_COLORS[key].tile.split(" ")[0]} ${color === key ? "border-white" : "border-transparent"}`} />
              ))}
            </div>
          </div>

          {/* Name + description */}
          <div className="grid grid-cols-1 gap-3">
            <div>
              <label className="text-xs font-semibold text-sc-dim uppercase tracking-wide">Name</label>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Flight Deal Hunter"
                className="w-full mt-1 bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-[16px] md:text-sm text-sc-text-bright focus:outline-none focus:border-sc-accent" />
            </div>
            <div>
              <label className="text-xs font-semibold text-sc-dim uppercase tracking-wide">One-line description</label>
              <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What does it do, in a sentence?"
                className="w-full mt-1 bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-[16px] md:text-sm text-sc-text-bright focus:outline-none focus:border-sc-accent" />
            </div>
          </div>

          {/* Personality / system prompt */}
          <div>
            <label className="text-xs font-semibold text-sc-dim uppercase tracking-wide">Personality &amp; instructions</label>
            <textarea value={systemPrompt} onChange={(e) => setSystemPrompt(e.target.value)} rows={5}
              placeholder="You are... Describe who the agent is, how it works step by step, and its standards."
              className="w-full mt-1 bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-sm text-sc-text-bright focus:outline-none focus:border-sc-accent resize-y font-mono" />
          </div>

          {/* Example goal */}
          <div>
            <label className="text-xs font-semibold text-sc-dim uppercase tracking-wide">Example goal (optional)</label>
            <input value={goalTemplate ?? ""} onChange={(e) => setGoalTemplate(e.target.value)} placeholder="Find round-trip flights from LAX under $400 next month"
              className="w-full mt-1 bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-[16px] md:text-sm text-sc-text-bright focus:outline-none focus:border-sc-accent" />
          </div>

          {/* Style + tools */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="text-xs font-semibold text-sc-dim uppercase tracking-wide">Works like a</label>
              <div className="flex flex-wrap gap-1.5 mt-1.5">
                {ASSISTANTS.map((a) => (
                  <button key={a.id} onClick={() => setAssistantId(a.id)}
                    className={`text-xs px-2.5 py-1.5 rounded-lg border ${assistantId === a.id ? "bg-sc-accent/20 border-sc-accent/50 text-sc-accent" : "border-sc-border text-sc-dim hover:text-sc-text"}`}>
                    {a.label}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="text-xs font-semibold text-sc-dim uppercase tracking-wide">Tools it can use</label>
              <div className="flex flex-wrap gap-1.5 mt-1.5">
                {ALL_TOOLS.map((t) => (
                  <button key={t} onClick={() => toggleTool(t)}
                    className={`text-[11px] px-2 py-1.5 rounded-lg border ${tools.includes(t) ? "bg-sc-accent/20 border-sc-accent/50 text-sc-accent" : "border-sc-border text-sc-dim hover:text-sc-text"}`}>
                    {t}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Limits */}
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="text-[11px] text-sc-dim block mb-1">Max steps</label>
              <input type="number" value={maxSteps} min={5} max={500} onChange={(e) => setMaxSteps(parseInt(e.target.value, 10) || 50)}
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sm text-sc-text-bright" />
            </div>
            <div>
              <label className="text-[11px] text-sc-dim block mb-1">Max cost ($)</label>
              <input type="number" value={maxCost} min={0.1} max={100} step={0.5} onChange={(e) => setMaxCost(parseFloat(e.target.value) || 5)}
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sm text-sc-text-bright" />
            </div>
            <div>
              <label className="text-[11px] text-sc-dim block mb-1">Timeout (min)</label>
              <input type="number" value={timeout} min={5} max={480} onChange={(e) => setTimeoutMin(parseInt(e.target.value, 10) || 120)}
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sm text-sc-text-bright" />
            </div>
          </div>

          {error && <p className="text-xs text-sc-error">{error}</p>}
        </div>

        {/* Footer actions */}
        <div className="flex items-center gap-2 p-4 border-t border-sc-border sticky bottom-0 bg-sc-surface md:rounded-b-2xl">
          <span className="text-[11px] text-sc-dim hidden sm:flex items-center gap-1"><Bot size={12} /> Saved to Your agents</span>
          <div className="ml-auto flex items-center gap-2">
            <button onClick={onClose} className="px-3 py-2 rounded-lg text-sm text-sc-muted hover:text-white border border-sc-border">Cancel</button>
            <button onClick={() => save.mutate()} disabled={!canSave}
              className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">
              {save.isPending ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />} Create agent
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
