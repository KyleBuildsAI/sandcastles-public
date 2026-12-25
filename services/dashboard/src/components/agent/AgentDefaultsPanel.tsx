/**
 * Agent Defaults panel.
 *
 * Lives on the Agents page (collapsible). Saves to localStorage via
 * useAgentDefaults. New runs read these values as initial dialog
 * state, but per-run overrides still beat them - exactly the same
 * way agent-level defaults beat backend defaults.
 *
 * Future: when a user_preferences table lands, swap the hook's
 * load/save with apiFetch calls - every component prop here stays
 * the same.
 */
import { useState } from "react"
import { Settings, ChevronDown, ChevronRight, RotateCcw, Sparkles, Brain, Zap } from "../../components/lucide"
import { useAgentDefaults, type ClarificationMode } from "../../hooks/useAgentDefaults"

const MODE_META: Record<ClarificationMode, { label: string; icon: typeof Sparkles; tone: string; blurb: string }> = {
  heavy:    { label: "Heavy human-in-loop", icon: Brain,    tone: "border-purple-500/40 bg-purple-500/10 text-purple-100",
              blurb: "Always asks 1-3 multiple-choice questions before research, and pauses on every meaningful assumption. Best for high-stakes work." },
  balanced: { label: "Balanced",            icon: Sparkles, tone: "border-sc-accent/40 bg-sc-accent/10 text-sc-accent",
              blurb: "Asks before research only when the request is ambiguous, and pauses on major assumptions. Good middle ground for most runs." },
  minimal:  { label: "Minimal",             icon: Zap,      tone: "border-emerald-500/40 bg-emerald-500/10 text-emerald-100",
              blurb: "Asks only when the run is blocked, unsafe, or unable to continue on its own. Pick when you trust the agent to push through." },
}

export function AgentDefaultsPanel() {
  const [open, setOpen] = useState(false)
  const { defaults, setMaxSteps, setMaxCost, setMaxDurationMin, setClarificationMode, setMaxParallelSubAgents, reset } = useAgentDefaults()

  return (
    <div className="rounded-xl border border-sc-border bg-sc-surface/40 overflow-hidden">
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center justify-between px-4 py-3 text-left hover:bg-sc-surface/60 transition-colors"
      >
        <span className="flex items-center gap-2 text-sm font-medium text-sc-text-bright">
          <Settings size={14} className="text-sc-muted" /> Agent Defaults
          <span className="text-[10px] text-sc-dim font-normal">
            {defaults.maxSteps} steps · ${defaults.maxCost.toFixed(2)} · {defaults.maxDurationMin}m · ≤{defaults.maxParallelSubAgents} parallel · {MODE_META[defaults.clarificationMode].label}
          </span>
        </span>
        {open ? <ChevronDown size={14} className="text-sc-dim" /> : <ChevronRight size={14} className="text-sc-dim" />}
      </button>

      {open && (
        <div className="px-4 pb-4 pt-1 space-y-4 border-t border-sc-border/60">
          <p className="text-[11px] text-sc-dim leading-relaxed">
            These defaults apply to new runs. The RunDialog still lets you override any of them per run.
          </p>

          {/* Numeric defaults */}
          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="text-[10px] text-sc-dim uppercase tracking-wider block mb-1">Default max steps</label>
              <input
                type="number"
                min={1}
                max={500}
                value={defaults.maxSteps}
                onChange={(e) => setMaxSteps(parseInt(e.target.value, 10))}
                className="w-full bg-sc-surface border border-sc-border rounded px-3 py-1.5 text-sm text-sc-text-bright"
              />
            </div>
            <div>
              <label className="text-[10px] text-sc-dim uppercase tracking-wider block mb-1">Default max cost ($)</label>
              <input
                type="number"
                min={0.01}
                max={50}
                step={0.5}
                value={defaults.maxCost}
                onChange={(e) => setMaxCost(parseFloat(e.target.value))}
                className="w-full bg-sc-surface border border-sc-border rounded px-3 py-1.5 text-sm text-sc-text-bright"
              />
            </div>
            <div>
              <label className="text-[10px] text-sc-dim uppercase tracking-wider block mb-1">Default duration (min)</label>
              <input
                type="number"
                min={5}
                max={240}
                step={5}
                value={defaults.maxDurationMin}
                onChange={(e) => setMaxDurationMin(parseInt(e.target.value, 10))}
                className="w-full bg-sc-surface border border-sc-border rounded px-3 py-1.5 text-sm text-sc-text-bright"
              />
            </div>
          </div>

          {/* Parallel sub-agent ceiling. Stored today, surfaced as the
              cap the future scheduler will respect. The Kanban
              Parallel-ready badge tells the user which cards would
              actually run together under this cap. */}
          <div>
            <label className="text-[10px] text-sc-dim uppercase tracking-wider block mb-1">
              Max parallel sub-agents
              <span className="text-sc-meta normal-case tracking-normal ml-1">- ceiling for concurrent execution (1-8). Runner is sequential today; the Kanban "Parallel-ready" badge previews which cards could run together.</span>
            </label>
            <input
              type="number"
              min={1}
              max={8}
              value={defaults.maxParallelSubAgents}
              onChange={(e) => setMaxParallelSubAgents(parseInt(e.target.value, 10))}
              className="w-32 bg-sc-surface border border-sc-border rounded px-3 py-1.5 text-sm text-sc-text-bright"
            />
          </div>

          {/* Clarification mode */}
          <div>
            <div className="text-[10px] text-sc-dim uppercase tracking-wider mb-1.5">Clarification mode</div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              {(Object.keys(MODE_META) as ClarificationMode[]).map((m) => {
                const meta = MODE_META[m]
                const Ico = meta.icon
                const active = defaults.clarificationMode === m
                return (
                  <button
                    key={m}
                    onClick={() => setClarificationMode(m)}
                    className={`text-left rounded-lg border p-3 transition-all ${
                      active
                        ? meta.tone
                        : "border-sc-border bg-sc-surface/40 text-sc-muted hover:border-sc-border-strong hover:text-sc-text-bright"
                    }`}
                  >
                    <div className="flex items-center gap-1.5 mb-1">
                      <Ico size={12} />
                      <span className="text-xs font-medium">{meta.label}</span>
                    </div>
                    <p className="text-[10px] leading-snug opacity-80">{meta.blurb}</p>
                  </button>
                )
              })}
            </div>
          </div>

          <div className="flex items-center justify-between pt-2 border-t border-sc-border/60">
            <span className="text-[10px] text-sc-meta">Stored locally in this browser. Backend sync coming.</span>
            <button
              onClick={reset}
              className="inline-flex items-center gap-1.5 text-[10px] px-2 py-1 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-secondary hover:bg-sc-border-strong"
            >
              <RotateCcw size={10} /> Reset to defaults
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
