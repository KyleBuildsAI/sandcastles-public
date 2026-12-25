import { useState, useMemo, useRef, useEffect } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "react-router-dom"
import { apiFetch } from "../lib/api"
import { formatDateTime } from "../lib/datetime"
import { useAgentDefaults, type ClarificationMode } from "../hooks/useAgentDefaults"
import { AgentDefaultsPanel } from "../components/agent/AgentDefaultsPanel"
import { getSelectableModels } from "../lib/model-selection"
import AgentCreator, { type CreatorSeed } from "../components/agents/AgentCreator"
import { AgentAvatar } from "../components/agents/agentLooks"
import {
  Bot, Play, Clock, DollarSign, Zap,
  Loader2, CheckCircle2, XCircle, Sparkles, History, ArrowRight, Send,
  Search, ChevronDown, ChevronRight, Pencil, X, Save, Star, Plus, Trash2, Wand2, Shapes,
} from "../components/lucide"

interface AgentDef {
  id: string; name: string; slug: string; description: string | null
  system_prompt: string; goal_template: string | null; assistant_id: string
  model: string | null; max_iterations: number; max_cost_usd: number
  timeout_minutes: number; tools: string[]; is_template: boolean; enabled: boolean
  run_count: number; last_run_status: string | null
  config?: { icon?: string; color?: string } | null
}

// The look for an agent: user's chosen icon/color from config, else the
// legacy per-slug icon map for the built-in presets.
function agentLook(agent: AgentDef): { icon?: string; color?: string } | undefined {
  if (agent.config?.icon) return { icon: agent.config.icon, color: agent.config.color }
  return LEGACY_LOOK[agent.slug]
}

interface HistoryRun { id: string; goal: string; status: string; agent_name: string; agent_slug: string; current_step: number; cost_usd: number; step_count: number; created_at: string; completed_at: string | null }
interface CraftResponse { ready: boolean; confidence: number; question?: string; suggestions?: string[]; agent_config?: { name: string; goal: string; template: string; max_iterations: number; max_cost_usd: number; tools: string[] } }

// Built-in presets predate the icon/color picker; map each to a look so the
// preset gallery renders with the same AgentAvatar as user-made agents.
const LEGACY_LOOK: Record<string, { icon: string; color: string }> = {
  research: { icon: "book", color: "accent" },
  coder: { icon: "code", color: "green" },
  data: { icon: "database", color: "purple" },
  "general-agent": { icon: "bot", color: "yellow" },
  "email-drafter": { icon: "mail", color: "cyan" },
  "blog-writer": { icon: "feather", color: "pink" },
  "competitive-analysis": { icon: "radar", color: "orange" },
  "bug-fixer": { icon: "bug", color: "red" },
  "api-builder": { icon: "code", color: "accent" },
  "resume-builder": { icon: "briefcase", color: "emerald" },
  "meeting-summarizer": { icon: "book", color: "sky" },
  "social-media": { icon: "globe", color: "fuchsia" },
  "market-research": { icon: "radar", color: "amber" },
  "code-reviewer": { icon: "code", color: "lime" },
  "business-plan": { icon: "briefcase", color: "accent" },
  "seo-optimizer": { icon: "target", color: "teal" },
  "learning-assistant": { icon: "graduation", color: "rose" },
  "travel-planner": { icon: "plane", color: "sky" },
  "test-writer": { icon: "flask", color: "green" },
  "doc-writer": { icon: "book", color: "accent" },
}

const statusBadge: Record<string, string> = {
  completed: "bg-green-500/20 text-green-400", failed: "bg-red-500/20 text-red-400",
  cancelled: "bg-sc-dim/20 text-sc-muted", running: "bg-yellow-500/20 text-yellow-400",
}

const ALL_TOOLS = ["web_search", "web_fetch", "code_execute", "shell_exec", "file_read", "file_write"]

// ===== Edit Agent Dialog =====

function EditAgentDialog({ agent, onClose }: { agent: AgentDef; onClose: () => void }) {
  const qc = useQueryClient()
  const [maxSteps, setMaxSteps] = useState(agent.max_iterations)
  const [maxCost, setMaxCost] = useState(agent.max_cost_usd)
  const [timeout, setTimeout_] = useState(agent.timeout_minutes)
  const [tools, setTools] = useState<string[]>(agent.tools)
  const [description, setDescription] = useState(agent.description ?? "")

  const save = useMutation({
    mutationFn: () => apiFetch(`/v1/agents/${agent.slug}`, {
      method: "PUT",
      body: JSON.stringify({ max_iterations: maxSteps, max_cost_usd: maxCost, timeout_minutes: timeout, tools, description }),
    }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["agents"] }); onClose() },
  })

  const toggleTool = (t: string) => setTools((prev) => prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t])

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-lg w-full p-6" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-3">
            <AgentAvatar look={agentLook(agent)} size={20} tile={false} />
            <h2 className="text-lg font-bold text-white">{agent.name}</h2>
          </div>
          <button onClick={onClose} className="text-sc-dim hover:text-white"><X size={18} /></button>
        </div>

        <div className="space-y-4">
          <div>
            <label className="text-xs text-sc-dim block mb-1">Description</label>
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2}
              className="w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-sm text-sc-text-bright" />
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="text-xs text-sc-dim block mb-1">Max Steps</label>
              <input type="number" value={maxSteps} onChange={(e) => setMaxSteps(parseInt(e.target.value, 10))}
                min={5} max={500} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright" />
            </div>
            <div>
              <label className="text-xs text-sc-dim block mb-1">Max Cost ($)</label>
              <input type="number" value={maxCost} onChange={(e) => setMaxCost(parseFloat(e.target.value))}
                min={0.10} max={100} step={0.50} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright" />
            </div>
            <div>
              <label className="text-xs text-sc-dim block mb-1">Timeout (min)</label>
              <input type="number" value={timeout} onChange={(e) => setTimeout_(parseInt(e.target.value, 10))}
                min={5} max={480} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright" />
            </div>
          </div>

          <div>
            <label className="text-xs text-sc-dim block mb-1">Tools</label>
            <div className="flex flex-wrap gap-2">
              {ALL_TOOLS.map((t) => (
                <button key={t} onClick={() => toggleTool(t)}
                  className={`text-xs px-3 py-1.5 rounded-lg border transition-colors ${tools.includes(t) ? "bg-sc-accent/20 border-sc-accent/50 text-sc-accent" : "bg-sc-elevated border-sc-border-strong text-sc-dim hover:text-sc-text-secondary"}`}>
                  {t}
                </button>
              ))}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button onClick={onClose} className="px-4 py-2 rounded text-sm text-sc-muted hover:text-white">Cancel</button>
            <button onClick={() => save.mutate()} disabled={save.isPending}
              className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">
              <Save size={14} /> {save.isPending ? "Saving..." : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ===== Run Dialog =====

// v1.4.2 - duration cap. UI bounds match server-side validation
// (config/sandcastles.yaml agent_caps.{min,max}). User picks minutes;
// API gets seconds.
const DURATION_MIN_MIN = 5
const DURATION_MAX_MIN = 240
const DURATION_DEFAULT_MIN = 60

function RunDialog({ agent, initialGoal, onClose }: { agent: AgentDef; initialGoal?: string; onClose: () => void }) {
  // Pull persisted user defaults FIRST. Initial dialog state prefers
  // the user's saved Agent Defaults over the agent definition's
  // baked-in values, so a user who set "30 steps default" sees 30 in
  // the dialog instead of having to retype every run.
  const { defaults: userDefaults } = useAgentDefaults()
  const [goal, setGoal] = useState(initialGoal ?? "")
  const [showSettings, setShowSettings] = useState(false)
  const [maxSteps, setMaxSteps] = useState(userDefaults.maxSteps || agent.max_iterations)
  const [maxCost, setMaxCost] = useState(userDefaults.maxCost || agent.max_cost_usd)
  // v1.4.2 - per-run wall-clock cap. Defaults to user's saved value
  // or the dialog's hardcoded 60-min fallback if unset.
  const [durationMin, setDurationMin] = useState<number>(userDefaults.maxDurationMin || DURATION_DEFAULT_MIN)
  // Mode is read-only at the dialog level today; users change it via
  // the Agent Defaults panel and it propagates to every new run.
  // (Kept as state so a future per-run override toggle can live here
  // without rewriting the body builder.)
  const [clarificationMode] = useState<ClarificationMode>(userDefaults.clarificationMode)
  // v1.4.0.1 Issue 4 - model selector. Default to the agent's
  // configured model; user can override per-run from the model_registry.
  const [selectedModel, setSelectedModel] = useState<string>(agent.model ?? "")
  const navigate = useNavigate()

  // Pull model options from the existing /v1/models route. Lazy: only
  // fetched when the dialog mounts.
  const { data: modelsData } = useQuery({
    queryKey: ["models-for-run-dialog"],
    queryFn: () => apiFetch<{ models: Array<{ name: string; tier: string; provider: string; enabled: boolean; favorited?: boolean }> }>("/v1/models"),
  })
  // Bug fix: every execution-side selector must show only favorited
  // models. The Models page is the only place that gets the full
  // discovery list. Single source of truth: getSelectableModels.
  const availableModels = getSelectableModels(modelsData?.models ?? [], { excludeDisabled: true, excludeUnhealthy: true })

  // Number coercion guard: parseInt/parseFloat of an empty input yields
  // NaN. Sending NaN as a JSON number serializes to `null`, which the
  // backend would treat as "use agent default" - silently restoring the
  // bug. Coerce to a sane fallback (the agent default) when the input
  // is empty or unparseable so the user's last-typed value or the
  // agent's baseline is what actually gets sent.
  const safeMaxSteps = Number.isFinite(maxSteps) && maxSteps >= 1
    ? Math.min(500, Math.floor(maxSteps))
    : agent.max_iterations
  const safeMaxCost = Number.isFinite(maxCost) && maxCost >= 0.0001
    ? Math.min(1000, maxCost)
    : Number(agent.max_cost_usd)

  const startRun = useMutation({
    mutationFn: (g: string) => apiFetch<{ run_id: string }>(`/v1/agents/${agent.slug}/runs`, {
      method: "POST",
      body: JSON.stringify({
        goal: g,
        // Send model only if it differs from the agent's default.
        // If empty / matches default, omit so backend uses agent.model
        // unchanged (preserves existing behavior).
        ...(selectedModel && selectedModel !== (agent.model ?? "") ? { model: selectedModel } : {}),
        max_duration_seconds: Math.max(DURATION_MIN_MIN, Math.min(DURATION_MAX_MIN, durationMin)) * 60,
        // Per-run override of agent caps (migration 061). Always sent so
        // the run row records exactly what the dialog showed; even when
        // the user didn't open Settings these match the agent default,
        // making the row self-describing for the run detail page.
        max_iterations: safeMaxSteps,
        max_cost_usd: safeMaxCost,
        // v1.5 - clarification mode (heavy / balanced / minimal). The
        // runner reads context.clarification_mode to decide whether to
        // run the pre-research gate and how aggressively to pause on
        // in-run assumptions.
        clarification_mode: clarificationMode,
      }),
    }),
    onSuccess: (data) => { onClose(); navigate(`/agents/${data.run_id}`) },
  })

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-lg w-full p-6" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3 mb-4">
          <AgentAvatar look={agentLook(agent)} size={20} tile={false} />
          <div>
            <h2 className="text-lg font-bold text-white">{agent.name}</h2>
            <p className="text-xs text-sc-dim">{agent.description}</p>
          </div>
        </div>
        <textarea value={goal} onChange={(e) => setGoal(e.target.value)} rows={4}
          placeholder={agent.goal_template?.replace(/\{\{\w+\}\}/g, "...") ?? "Describe what the agent should accomplish..."}
          className="w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-sm text-sc-text-bright mb-3" autoFocus />
        <button onClick={() => setShowSettings(!showSettings)} className="flex items-center gap-1 text-xs text-sc-dim hover:text-sc-text-secondary mb-3">
          {showSettings ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Settings
        </button>
        {showSettings && (
          <div className="space-y-3 mb-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-[10px] text-sc-dim block mb-1">Max Steps</label>
                <input type="number" value={maxSteps} onChange={(e) => setMaxSteps(parseInt(e.target.value, 10))}
                  min={1} max={200} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sm text-sc-text-bright" />
              </div>
              <div>
                <label className="text-[10px] text-sc-dim block mb-1">Max Cost ($)</label>
                <input type="number" value={maxCost} onChange={(e) => setMaxCost(parseFloat(e.target.value))}
                  min={0.01} max={50} step={0.5} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sm text-sc-text-bright" />
              </div>
            </div>
            {/* v1.4.2 - per-run wall-clock cap. 5 min - 4 hr.
                Server-validates and returns 400 outside the range. */}
            <div>
              <label className="text-[10px] text-sc-dim block mb-1">
                Max Duration (minutes) <span className="text-sc-meta">- extends via Continue when the cap is hit</span>
              </label>
              <input
                type="number"
                value={durationMin}
                onChange={(e) => {
                  const n = parseInt(e.target.value, 10)
                  if (Number.isFinite(n)) setDurationMin(Math.max(DURATION_MIN_MIN, Math.min(DURATION_MAX_MIN, n)))
                }}
                min={DURATION_MIN_MIN}
                max={DURATION_MAX_MIN}
                step={5}
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sm text-sc-text-bright"
              />
            </div>
            {/* v1.4.2 Issue 2 - show the actual tools, not just the count.
                ≤4: vertical list (easy to scan). ≥5: comma list (compact).
                Source is agent.tools[] which is already on the AgentDef. */}
            {agent.tools.length > 0 && (
              <div>
                <label className="text-[10px] text-sc-dim block mb-1">Tools ({agent.tools.length})</label>
                {agent.tools.length <= 4 ? (
                  <ul className="text-xs text-sc-text-secondary space-y-1 bg-sc-elevated/50 border border-sc-border-strong rounded px-3 py-2">
                    {agent.tools.map((t) => (
                      <li key={t} className="font-mono">{t}</li>
                    ))}
                  </ul>
                ) : (
                  <div className="text-xs text-sc-text-secondary font-mono bg-sc-elevated/50 border border-sc-border-strong rounded px-3 py-2">
                    {agent.tools.join(", ")}
                  </div>
                )}
              </div>
            )}
            {/* v1.4.0.1 Issue 4 - per-run model override. Default = agent default. */}
            <div>
              <label className="text-[10px] text-sc-dim block mb-1">
                Model {selectedModel === (agent.model ?? "") && <span className="text-sc-meta">(agent default)</span>}
              </label>
              <select
                value={selectedModel}
                onChange={(e) => setSelectedModel(e.target.value)}
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sm text-sc-text-bright"
              >
                {agent.model && (
                  <option value={agent.model}>{agent.model} (agent default)</option>
                )}
                {availableModels
                  .filter((m) => m.name !== (agent.model ?? ""))
                  .map((m) => (
                    <option key={m.name} value={m.name}>
                      {m.favorited ? "★ " : ""}{m.name} - {m.provider} / {m.tier}
                    </option>
                  ))}
              </select>
            </div>
          </div>
        )}
        <div className="flex items-center gap-4 text-xs text-sc-dim mb-4">
          <span className="flex items-center gap-1"><Zap size={12} /> {maxSteps} steps</span>
          <span className="flex items-center gap-1"><DollarSign size={12} /> ${maxCost.toFixed(2)}</span>
          <span className="flex items-center gap-1"><Clock size={12} /> {durationMin}m</span>
          <span>{agent.tools.length} tools</span>
        </div>
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="px-4 py-2 rounded text-sm text-sc-muted hover:text-white">Cancel</button>
          <button onClick={() => goal.trim() && startRun.mutate(goal.trim())} disabled={!goal.trim() || startRun.isPending}
            className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">
            <Play size={14} /> {startRun.isPending ? "Starting..." : "Run Agent"}
          </button>
        </div>
        {startRun.isError && <div className="mt-3 p-2 rounded bg-red-500/10 border border-red-500/30 text-xs text-red-400">{startRun.error instanceof Error ? startRun.error.message : "Failed"}</div>}
      </div>
    </div>
  )
}

// ===== Prompt Wizard (Chat-style) =====

interface WizardMessage { role: "user" | "assistant"; text: string; suggestions?: string[]; confidence?: number; config?: CraftResponse["agent_config"] }

function PromptWizard({ onClose }: { onClose: () => void }) {
  const [input, setInput] = useState("")
  const [messages, setMessages] = useState<WizardMessage[]>([
    { role: "assistant", text: "What would you like an agent to do? Describe the task and I'll help you set it up.", confidence: 0 },
  ])
  const [apiContext, setApiContext] = useState<Array<{ role: string; content: string }>>([])
  const navigate = useNavigate()

  // v1.5 - model gate. Wizard requires the user to pick a favorited
  // model BEFORE any LLM call fires. Empty selection or non-favorite
  // selection blocks the chat input. Models page is the only place
  // that can edit favorites; we link there from the empty state.
  const { data: modelsData } = useQuery({
    queryKey: ["models-for-wizard"],
    queryFn: () => apiFetch<{ models: Array<{ name: string; provider?: string; tier?: string; enabled?: boolean; favorited?: boolean; health_status?: string | null }> }>("/v1/models"),
  })
  const allModels = modelsData?.models ?? []
  const favoriteModels = getSelectableModels(allModels, { excludeDisabled: true, excludeUnhealthy: true })
  const [selectedModel, setSelectedModel] = useState<string | null>(null)
  // Auto-select first favorite when the list arrives + user hasn't picked yet.
  useEffect(() => {
    if (!selectedModel && favoriteModels.length > 0) setSelectedModel(favoriteModels[0].name)
  }, [favoriteModels, selectedModel])
  const modelOk = selectedModel && favoriteModels.some((m) => m.name === selectedModel)
  const [setupConfirmed, setSetupConfirmed] = useState(false)

  const craft = useMutation({
    mutationFn: (desc: string) => apiFetch<CraftResponse>("/v1/agents/craft-prompt", {
      method: "POST", body: JSON.stringify({ description: desc, context: apiContext, model: selectedModel }),
    }),
    onSuccess: (data, userText) => {
      const assistantMsg: WizardMessage = { role: "assistant", text: data.question ?? "", confidence: data.confidence ?? 0, suggestions: data.suggestions, config: data.ready ? data.agent_config : undefined }
      if (data.ready && data.agent_config) assistantMsg.text = `I'm ${data.confidence}% confident I have what I need. Here's the agent I'd create:`
      setMessages((prev) => [...prev, { role: "user", text: userText }, assistantMsg])
      setApiContext((prev) => [...prev, { role: "user", content: userText }, { role: "assistant", content: JSON.stringify(data) }])
      setInput("")
    },
  })

  const startFromConfig = useMutation({
    mutationFn: (config: CraftResponse["agent_config"]) => {
      if (!config) throw new Error("No config")
      return apiFetch<{ run_id: string }>(`/v1/agents/${config.template}/runs`, { method: "POST", body: JSON.stringify({ goal: config.goal }) })
    },
    onSuccess: (data) => { onClose(); navigate(`/agents/${data.run_id}`) },
  })

  const sendMessage = (text: string) => { if (text.trim() && !craft.isPending) craft.mutate(text.trim()) }

  return (
    <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-[#0a0a0a] border border-sc-border rounded-2xl w-full max-w-2xl h-[80vh] flex flex-col shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-sc-border">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-yellow-500 to-orange-600 flex items-center justify-center"><Sparkles size={16} className="text-white" /></div>
            <div><h2 className="text-base font-semibold text-white">Agent Wizard</h2><p className="text-[11px] text-sc-dim">Interactive prompt crafting</p></div>
          </div>
          <button onClick={onClose} className="text-sc-dim hover:text-white text-lg">&times;</button>
        </div>

        {/* v1.5 ModelGate - must pick a favorite model before any LLM
            call. Renders the setup step described in the spec. */}
        {!setupConfirmed && (
          <div className="flex-1 overflow-y-auto px-5 py-6">
            <div className="text-[10px] uppercase tracking-[0.18em] text-sc-dim mb-2">Step 1 of 2 · Setup</div>
            <h3 className="text-lg font-semibold text-white mb-1">Pick a model to power the Wizard</h3>
            <p className="text-xs text-sc-muted mb-5 leading-relaxed">
              The Wizard will use this model to ask clarifying questions and generate the agent config.
              Only your favorited models are shown - favorite more in the Models section if you don't see what you need.
            </p>

            {favoriteModels.length === 0 ? (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-5 text-center">
                <Star size={20} className="mx-auto text-amber-400 mb-2" />
                <h4 className="text-sm font-medium text-amber-200">No models available</h4>
                <p className="text-xs text-amber-200/70 mt-1 leading-relaxed">
                  Enable a model in the Models section before using the Wizard.
                </p>
                <button
                  onClick={() => { onClose(); navigate("/models") }}
                  className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-amber-500/15 text-amber-200 border border-amber-500/40 hover:bg-amber-500/25"
                >
                  <Star size={11} fill="currentColor" /> Open Models
                </button>
              </div>
            ) : (
              <>
                <div className="space-y-2 mb-4">
                  {favoriteModels.map((m) => {
                    const active = selectedModel === m.name
                    return (
                      <button
                        key={m.name}
                        onClick={() => setSelectedModel(m.name)}
                        className={`w-full text-left px-4 py-3 rounded-xl border transition-all flex items-center gap-3 ${
                          active
                            ? "bg-sc-accent/10 border-sc-accent/40 ring-1 ring-sc-accent/30"
                            : "bg-sc-surface border-sc-border hover:border-sc-border-strong"
                        }`}
                      >
                        <span className={`w-4 h-4 rounded-full border ${active ? "bg-sc-accent border-sc-accent" : "border-sc-border-strong"}`} />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <Star size={11} className="text-amber-400 shrink-0" fill="currentColor" />
                            <span className="text-sm font-medium text-white truncate">{m.name}</span>
                            {m.provider && (
                              <span className={`text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded ${
                                m.provider === "lm_studio" || m.provider === "ollama"
                                  ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                                  : "bg-sc-accent/15 text-sc-accent border border-sc-accent/30"
                              }`}>
                                {m.provider === "lm_studio" || m.provider === "ollama" ? "Local" : "API"}
                              </span>
                            )}
                          </div>
                          {m.provider && <div className="text-[10px] text-sc-dim mt-0.5 capitalize">{m.provider}{m.tier ? ` · ${m.tier}` : ""}</div>}
                        </div>
                      </button>
                    )
                  })}
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] text-sc-dim">
                    {modelOk ? "Ready to start." : "Select a favorite model to continue."}
                  </span>
                  <button
                    onClick={() => setSetupConfirmed(true)}
                    disabled={!modelOk}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    Start Wizard <Send size={13} />
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {setupConfirmed && (
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {/* Persistent reminder strip - model context the Wizard is using */}
          <div className="text-[10px] uppercase tracking-wider text-sc-dim flex items-center gap-2">
            <Sparkles size={10} className="text-sc-accent" /> Powered by
            <span className="text-sc-text-secondary font-mono">{selectedModel}</span>
            {!modelOk && (
              <span className="ml-1 text-amber-300 normal-case tracking-normal">
                (no longer favorited - pick another or close the Wizard)
              </span>
            )}
          </div>
          {messages.map((msg, i) => (
            <div key={i}>
              {msg.role === "user" ? (
                <div className="flex justify-end"><div className="bg-sc-elevated rounded-2xl rounded-br-sm px-4 py-3 max-w-[80%]"><p className="text-sm text-sc-text-bright">{msg.text}</p></div></div>
              ) : (
                <div className="space-y-3">
                  <div className="max-w-[85%]">
                    <p className="text-sm text-sc-text-secondary leading-relaxed">{msg.text}</p>
                    {msg.confidence !== undefined && msg.confidence > 0 && !msg.config && (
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
                        <button key={j} onClick={() => sendMessage(s)} className="w-full text-left px-4 py-3 rounded-xl bg-sc-surface border border-sc-border-strong hover:border-sc-accent/50 hover:bg-sc-elevated transition-all group flex items-center gap-3">
                          <span className="w-6 h-6 rounded-full border-2 border-sc-meta group-hover:border-sc-accent flex items-center justify-center shrink-0 text-xs text-sc-dim group-hover:text-sc-accent font-medium transition-colors">{String.fromCharCode(65 + j)}</span>
                          <span className="text-sm text-sc-text-secondary group-hover:text-white transition-colors">{s}</span>
                        </button>
                      ))}
                      <div className="flex items-center gap-2 pt-1"><div className="h-px flex-1 bg-sc-elevated" /><span className="text-[10px] text-sc-meta uppercase">or type your own answer below</span><div className="h-px flex-1 bg-sc-elevated" /></div>
                    </div>
                  )}
                  {msg.config && (
                    <div className="p-4 bg-green-500/5 border border-green-500/20 rounded-xl max-w-[85%]">
                      <div className="flex items-center gap-2 mb-3"><CheckCircle2 size={16} className="text-green-400" /><span className="text-sm font-medium text-green-400">Ready to launch</span></div>
                      <div className="space-y-2 text-sm mb-4">
                        <div className="flex gap-2"><span className="text-sc-dim">Name:</span><span className="text-white font-medium">{msg.config.name}</span></div>
                        <div><span className="text-sc-dim">Goal:</span><p className="text-sc-text-secondary mt-1 text-xs bg-sc-surface rounded-lg p-3">{msg.config.goal}</p></div>
                        <div className="flex gap-4 text-xs text-sc-dim">
                          <span className="flex items-center gap-1"><Zap size={10} /> {msg.config.max_iterations} steps</span>
                          <span className="flex items-center gap-1"><DollarSign size={10} /> ${msg.config.max_cost_usd?.toFixed(2)}</span>
                        </div>
                      </div>
                      <button onClick={() => startFromConfig.mutate(msg.config)} disabled={startFromConfig.isPending}
                        className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm bg-green-600 text-white hover:bg-green-500 disabled:opacity-50 font-medium">
                        <Play size={14} /> {startFromConfig.isPending ? "Starting..." : "Create & Run Agent"}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
          {craft.isPending && <div className="flex items-center gap-2 text-sm text-sc-dim"><Loader2 size={14} className="animate-spin" /> Thinking...</div>}
          <div ref={(el) => { if (el) el.scrollIntoView({ behavior: "smooth" }) }} />
        </div>
        )}
        {setupConfirmed && (
        <div className="px-5 py-4 border-t border-sc-border">
          <div className="flex gap-3 items-end">
            <textarea value={input} onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMessage(input) } }}
              placeholder={messages.length <= 1 ? "Describe what you want the agent to do..." : "Answer or add details..."} rows={2}
              disabled={!modelOk}
              className="flex-1 bg-sc-surface border border-sc-border-strong rounded-xl px-4 py-3 text-sm text-sc-text-bright resize-none focus:outline-none focus:border-sc-meta disabled:opacity-50"
              autoFocus />
            <button onClick={() => sendMessage(input)} disabled={!input.trim() || craft.isPending || !modelOk}
              className="p-3 rounded-xl bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-30 shrink-0">
              {craft.isPending ? <Loader2 size={18} className="animate-spin" /> : <Send size={18} />}
            </button>
          </div>
        </div>
        )}
      </div>
    </div>
  )
}

// ===== Main Page =====

// Turn a preset (or any existing agent) into a seed the creator opens with,
// so "start from this" pre-fills every field for the user to make their own.
function seedFromAgent(agent: AgentDef): CreatorSeed {
  return {
    name: agent.is_template ? `My ${agent.name}` : agent.name,
    description: agent.description ?? "",
    system_prompt: agent.system_prompt,
    goal_template: agent.goal_template,
    assistant_id: agent.assistant_id,
    tools: agent.tools,
    max_iterations: agent.max_iterations,
    max_cost_usd: agent.max_cost_usd,
    timeout_minutes: agent.timeout_minutes,
    config: agentLook(agent),
    fromPresetName: agent.name,
  }
}

export default function Agents() {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [runAgent, setRunAgent] = useState<{ agent: AgentDef; goal?: string } | null>(null)
  const [editAgent, setEditAgent] = useState<AgentDef | null>(null)
  const [showWizard, setShowWizard] = useState(false)
  const [creator, setCreator] = useState<{ seed?: CreatorSeed } | null>(null)
  const [ideaSeed, setIdeaSeed] = useState("")
  const [showHistory, setShowHistory] = useState(true)
  const [showPresets, setShowPresets] = useState(false)
  const historyRef = useRef<HTMLDivElement>(null)
  const [search, setSearch] = useState("")

  const { data, isLoading } = useQuery({ queryKey: ["agents"], queryFn: () => apiFetch<{ agents: AgentDef[] }>("/v1/agents") })
  const { data: activeData } = useQuery({
    queryKey: ["agent-runs-active"],
    queryFn: () => apiFetch<{ runs: Array<{ id: string; agent_name: string; goal: string; status: string; current_step: number; cost_usd: number }> }>("/v1/agent-runs/active"),
    refetchInterval: 5000,
  })
  const { data: historyData } = useQuery({
    queryKey: ["agent-history"], queryFn: () => apiFetch<{ runs: HistoryRun[]; total: number }>("/v1/agent-runs/history?limit=20"), enabled: showHistory,
  })

  const del = useMutation({
    mutationFn: (slug: string) => apiFetch(`/v1/agents/${slug}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["agents"] }),
  })

  const agents = data?.agents ?? []
  const activeRuns = activeData?.runs ?? []
  const history = historyData?.runs ?? []

  const filtered = useMemo(() => {
    if (!search.trim()) return agents
    const q = search.toLowerCase()
    return agents.filter((a) => a.name.toLowerCase().includes(q) || (a.description ?? "").toLowerCase().includes(q) || a.slug.includes(q) || a.tools.some((t) => t.includes(q)))
  }, [agents, search])

  const myAgents = filtered.filter((a) => !a.is_template)
  const presets = filtered.filter((a) => a.is_template)

  const openCreatorFromIdea = () => {
    setCreator({ seed: ideaSeed.trim() ? { idea: ideaSeed.trim() } : undefined })
    setIdeaSeed("")
  }

  if (isLoading) return <div className="flex items-center justify-center h-96 text-sc-dim"><Loader2 size={24} className="animate-spin" /></div>

  return (
    <div className="max-w-6xl space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <h1 className="text-2xl font-bold text-white">Agents</h1>
          {activeRuns.length > 0 && (
            <span className="flex items-center gap-1 text-xs bg-yellow-500/20 text-yellow-400 px-2 py-0.5 rounded-full">
              <Loader2 size={10} className="animate-spin" /> {activeRuns.length} active
            </span>
          )}
        </div>
        <button onClick={() => { setShowHistory(true); setTimeout(() => historyRef.current?.scrollIntoView({ behavior: "smooth" }), 100) }}
          className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-sm bg-sc-elevated text-sc-muted hover:text-white transition-colors">
          <History size={14} /> History
        </button>
      </div>

      {/* Create hero - the primary action: build your own agent */}
      <div className="rounded-2xl border border-sc-accent/25 bg-gradient-to-br from-sc-accent/[0.12] via-sc-accent/[0.04] to-transparent p-5">
        <div className="flex items-center gap-2 mb-1">
          <Sparkles size={18} className="text-sc-accent" />
          <h2 className="text-lg font-bold text-white">Build your own agent</h2>
        </div>
        <p className="text-sm text-sc-muted mb-3 max-w-2xl">
          Describe what you want it to do and AI drafts the whole thing, then you make it yours: name it, pick its
          look, tweak its personality, and it lands in Your agents.
        </p>
        <div className="flex flex-col sm:flex-row gap-2">
          <input value={ideaSeed} onChange={(e) => setIdeaSeed(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") openCreatorFromIdea() }}
            placeholder="e.g. an agent that tracks my competitors and writes me a weekly briefing"
            className="flex-1 bg-sc-elevated border border-sc-border-strong rounded-lg px-3.5 py-2.5 text-[16px] sm:text-sm text-sc-text-bright focus:outline-none focus:border-sc-accent" />
          <div className="flex gap-2">
            <button onClick={openCreatorFromIdea}
              className="flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg text-sm font-semibold bg-sc-accent text-white hover:bg-sc-accent-hover shrink-0">
              <Wand2 size={15} /> Create
            </button>
            <button onClick={() => { setShowPresets(true); setTimeout(() => document.getElementById("agent-presets")?.scrollIntoView({ behavior: "smooth" }), 60) }}
              className="flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-lg text-sm border border-sc-border text-sc-muted hover:text-white hover:border-sc-accent shrink-0"
              title="Start from a ready-made preset">
              <Shapes size={15} /> <span className="hidden sm:inline">Presets</span>
            </button>
          </div>
        </div>
      </div>

      {/* Agent Defaults - collapsible, localStorage-backed */}
      <AgentDefaultsPanel />

      {/* Search */}
      <div className="relative">
        <Search size={16} className="absolute left-3 top-2.5 text-sc-dim" />
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search agents by name, description, or tool..."
          className="w-full bg-sc-surface border border-sc-border rounded-xl px-4 py-2.5 pl-10 text-sm text-sc-text-bright focus:outline-none focus:border-sc-meta" />
      </div>

      {/* Active Runs */}
      {activeRuns.length > 0 && (
        <div>
          <h2 className="text-xs font-medium text-sc-dim uppercase tracking-wide mb-2">Active Runs</h2>
          <div className="space-y-2">
            {activeRuns.map((run) => (
              <button key={run.id} onClick={() => navigate(`/agents/${run.id}`)}
                className="w-full text-left p-3 bg-sc-surface border border-sc-border rounded-lg hover:border-sc-meta transition-colors flex items-center gap-3">
                <Loader2 size={16} className="text-yellow-400 animate-spin shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-white truncate">{run.goal}</div>
                  <div className="text-xs text-sc-dim">{run.agent_name} &middot; Step {run.current_step} &middot; ${Number(run.cost_usd).toFixed(4)}</div>
                </div>
                <ArrowRight size={14} className="text-sc-meta" />
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Your agents */}
      <div>
        <div className="flex items-center gap-2 mb-2">
          <h2 className="text-xs font-medium text-sc-dim uppercase tracking-wide">Your agents</h2>
          <span className="text-[10px] text-sc-meta">{myAgents.length}</span>
        </div>
        <div className="grid md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
          {/* Create card - always first */}
          <button onClick={() => setCreator({})}
            className="min-h-[9.5rem] p-4 rounded-xl border border-dashed border-sc-border hover:border-sc-accent hover:bg-sc-accent/[0.04] transition-colors flex flex-col items-center justify-center gap-2 text-sc-muted hover:text-sc-accent">
            <span className="w-10 h-10 rounded-full bg-sc-accent/10 flex items-center justify-center"><Plus size={20} /></span>
            <span className="text-sm font-medium">New agent</span>
          </button>
          {myAgents.map((agent) => (
            <AgentCard key={agent.id} agent={agent} onRun={() => setRunAgent({ agent })} onEdit={() => setEditAgent(agent)}
              onDuplicate={() => setCreator({ seed: seedFromAgent(agent) })}
              onDelete={() => { if (confirm(`Delete "${agent.name}"? This cannot be undone.`)) del.mutate(agent.slug) }} />
          ))}
        </div>
        {myAgents.length === 0 && !search && (
          <p className="text-xs text-sc-dim mt-2">No agents of your own yet. Describe one above, or start from a preset below.</p>
        )}
      </div>

      {/* Presets */}
      <div id="agent-presets">
        <button onClick={() => setShowPresets((v) => !v)} className="flex items-center gap-1.5 mb-2 text-xs font-medium text-sc-dim uppercase tracking-wide hover:text-sc-text">
          {showPresets ? <ChevronDown size={13} /> : <ChevronRight size={13} />} Start from a preset
          <span className="text-[10px] text-sc-meta normal-case">{presets.length} ready-made</span>
        </button>
        {showPresets && (
          <div className="grid md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
            {presets.map((agent) => (
              <div key={agent.id} className="p-4 bg-sc-surface border border-sc-border rounded-xl hover:border-sc-meta transition-colors group flex flex-col">
                <div className="flex items-center gap-2 mb-2">
                  <AgentAvatar look={agentLook(agent)} size={18} />
                  <h3 className="text-sm font-semibold text-white truncate">{agent.name}</h3>
                </div>
                <p className="text-xs text-sc-dim mb-3 line-clamp-2 min-h-[2rem] flex-1">{agent.description}</p>
                <div className="flex gap-1.5">
                  <button onClick={() => setCreator({ seed: seedFromAgent(agent) })}
                    className="flex-1 flex items-center justify-center gap-1.5 px-2 py-2 rounded-lg text-xs bg-sc-accent/10 text-sc-accent hover:bg-sc-accent/20 transition-colors">
                    <Plus size={12} /> Use this
                  </button>
                  <button onClick={() => setRunAgent({ agent })} title="Run the preset directly"
                    className="flex items-center justify-center gap-1 px-2.5 py-2 rounded-lg text-xs border border-sc-border text-sc-muted hover:text-white">
                    <Play size={12} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {filtered.length === 0 && search && (
        <div className="p-8 text-center text-sm text-sc-dim">No agents match "{search}"</div>
      )}

      {/* History */}
      {showHistory && (
        <div ref={historyRef}>
          <h2 className="text-xs font-medium text-sc-dim uppercase tracking-wide mb-2">Run History</h2>
          {history.length > 0 ? (
            <div className="space-y-2">
              {history.map((run) => (
                <button key={run.id} onClick={() => navigate(`/agents/${run.id}`)}
                  className="w-full text-left p-3 bg-sc-surface border border-sc-border rounded-lg hover:border-sc-meta transition-colors flex items-center gap-3">
                  {run.status === "completed" ? <CheckCircle2 size={16} className="text-green-400 shrink-0" /> :
                   run.status === "failed" ? <XCircle size={16} className="text-red-400 shrink-0" /> :
                   <Bot size={16} className="text-sc-dim shrink-0" />}
                  <div className="flex-1 min-w-0">
                    <div className="text-sm text-white truncate">{run.goal}</div>
                    <div className="text-xs text-sc-dim">{run.agent_name} &middot; {run.step_count} steps &middot; ${Number(run.cost_usd).toFixed(4)} &middot; {formatDateTime(run.created_at)}</div>
                  </div>
                  <span className={`text-[10px] px-2 py-0.5 rounded-full ${statusBadge[run.status] ?? "bg-sc-border-strong text-sc-muted"}`}>{run.status}</span>
                </button>
              ))}
            </div>
          ) : <div className="p-6 rounded-lg border border-sc-border bg-sc-surface text-center text-sm text-sc-dim">No completed runs yet</div>}
        </div>
      )}

      {/* Dialogs */}
      {creator && <AgentCreator seed={creator.seed} onClose={() => setCreator(null)} />}
      {runAgent && <RunDialog agent={runAgent.agent} initialGoal={runAgent.goal} onClose={() => setRunAgent(null)} />}
      {editAgent && <EditAgentDialog agent={editAgent} onClose={() => setEditAgent(null)} />}
      {showWizard && <PromptWizard onClose={() => setShowWizard(false)} />}
    </div>
  )
}

// ===== Your-agent card (icon, quick stats, run/duplicate/edit/delete) =====

function AgentCard({ agent, onRun, onEdit, onDuplicate, onDelete }: {
  agent: AgentDef; onRun: () => void; onEdit: () => void; onDuplicate: () => void; onDelete: () => void
}) {
  return (
    <div className="p-4 bg-sc-surface border border-sc-border rounded-xl hover:border-sc-meta transition-colors group flex flex-col">
      <div className="flex items-start gap-2 mb-2">
        <AgentAvatar look={agentLook(agent)} size={18} />
        <h3 className="text-sm font-semibold text-white truncate flex-1 pt-1">{agent.name}</h3>
        <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
          <button onClick={onDuplicate} className="p-1 text-sc-meta hover:text-sc-accent" title="Duplicate"><Plus size={13} /></button>
          <button onClick={onEdit} className="p-1 text-sc-meta hover:text-sc-text-secondary" title="Edit"><Pencil size={12} /></button>
          <button onClick={onDelete} className="p-1 text-sc-meta hover:text-sc-error" title="Delete"><Trash2 size={12} /></button>
        </div>
      </div>
      <p className="text-xs text-sc-dim mb-3 line-clamp-2 min-h-[2rem] flex-1">{agent.description}</p>
      <div className="flex items-center gap-2 text-[10px] text-sc-meta mb-3">
        <span>{agent.max_iterations} steps</span><span>&middot;</span>
        <span>${agent.max_cost_usd.toFixed(2)}</span><span>&middot;</span>
        <span>{agent.tools.length} tools</span>
        {agent.run_count > 0 && <><span>&middot;</span><span>{agent.run_count} runs</span></>}
      </div>
      <button onClick={onRun}
        className="w-full flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs bg-sc-accent/10 text-sc-accent hover:bg-sc-accent/20 transition-colors">
        <Play size={12} /> Run
      </button>
    </div>
  )
}
