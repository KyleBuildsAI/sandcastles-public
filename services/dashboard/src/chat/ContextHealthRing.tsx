/**
 * Context-rot health ring rendered next to the model selector in the
 * chat header. Server-computed: this component is a pure renderer.
 *
 * Center text is the integer percent (no `%` sign - the ring shape
 * implies it). Click to reveal a popover with raw token counts and
 * the threshold zones for the active model's window.
 */

import { useState } from "react"

export interface SignalStats {
  state: "green" | "yellow" | "red"
  value: number
  thresholds: { green: number; yellow: number; red: number }
  details?: Record<string, number>
}

export interface ContextHealth {
  state: "green" | "yellow" | "red"
  tokensUsed: number
  contextWindow: number
  percentUsed: number
  thresholds: { green: number; yellow: number; red: number }
  signals?: {
    tokens: SignalStats
    tool_density: SignalStats
    self_correction: SignalStats
    drift: SignalStats | null
  }
  dominant_signal?: "tokens" | "tool_density" | "self_correction" | "drift"
}

const STATE_COLORS: Record<ContextHealth["state"], string> = {
  // Reuse existing @theme tokens - green=completion, yellow=glyph-gold,
  // red=error. Avoids inline color additions per SANDCASTLES.md.
  green: "var(--color-sc-completion)",
  yellow: "var(--color-sc-glyph-gold)",
  red: "var(--color-sc-error)",
}

const STATE_LABELS: Record<ContextHealth["state"], string> = {
  green: "Fresh - safe to continue",
  yellow: "Getting noisy - consider summarizing",
  red: "Degrading - start a new conversation",
}

function SignalRow({ name, stats, suffix, detail }: {
  name: string
  stats: SignalStats
  suffix: string
  detail?: string
}) {
  const color = STATE_COLORS[stats.state]
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="flex items-center gap-1.5 text-sc-muted">
        <span className="inline-block w-1.5 h-1.5 rounded-full" style={{ backgroundColor: color }} />
        {name}
      </span>
      <span className="tabular-nums" style={{ color }}>
        {stats.value.toFixed(1)}{suffix}
        {detail && <span className="text-sc-dim ml-1">· {detail}</span>}
      </span>
    </div>
  )
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

export function ContextHealthRing({ health, onFork, forking }: {
  health: ContextHealth
  onFork?: () => void
  forking?: boolean
}) {
  const [open, setOpen] = useState(false)
  const color = STATE_COLORS[health.state]
  const label = STATE_LABELS[health.state]

  // SVG arc geometry. r=14, stroke=3 → outer extent 32px, fits the
  // model selector's pill height (py-1.5 + ~14px text). Circumference
  // is 2π·r; dasharray pairs (filled, gap) to draw the percentage arc.
  const r = 14
  const c = 2 * Math.PI * r
  const filled = (Math.min(100, health.percentUsed) / 100) * c

  const titleText =
    `Context: ${Math.round(health.percentUsed)}% of ${fmtTokens(health.contextWindow)} - ${label}`

  return (
    <div className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex items-center justify-center rounded-full bg-sc-surface border border-sc-border hover:bg-sc-elevated transition-colors w-9 h-9"
        title={titleText}
        aria-label={titleText}
      >
        <svg width={32} height={32} viewBox="0 0 32 32" className="-rotate-90">
          <circle
            cx={16}
            cy={16}
            r={r}
            fill="none"
            stroke="var(--color-sc-border-strong)"
            strokeWidth={3}
          />
          <circle
            cx={16}
            cy={16}
            r={r}
            fill="none"
            stroke={color}
            strokeWidth={3}
            strokeLinecap="round"
            strokeDasharray={`${filled} ${c}`}
          />
        </svg>
        <span
          className="absolute text-[9px] font-semibold tabular-nums leading-none"
          style={{ color }}
        >
          {Math.round(health.percentUsed)}
        </span>
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute top-full right-0 mt-2 w-64 bg-sc-elevated border border-sc-border rounded-xl shadow-lg z-50 p-3 text-xs">
            <div className="flex items-center justify-between mb-2">
              <span className="text-sc-text font-medium">Context health</span>
              <span
                className="px-1.5 py-0.5 rounded-full text-[10px] uppercase tracking-wider font-semibold"
                style={{ backgroundColor: `color-mix(in oklab, ${color} 18%, transparent)`, color, borderColor: `color-mix(in oklab, ${color} 40%, transparent)`, borderWidth: 1, borderStyle: "solid" }}
              >
                {health.state}
              </span>
            </div>
            <p className="text-sc-muted leading-snug mb-2">{label}.</p>
            <div className="space-y-1 text-sc-dim">
              <div className="flex justify-between">
                <span>Tokens in context</span>
                <span className="text-sc-text tabular-nums">{fmtTokens(health.tokensUsed)}</span>
              </div>
              <div className="flex justify-between">
                <span>Model window</span>
                <span className="text-sc-text tabular-nums">{fmtTokens(health.contextWindow)}</span>
              </div>
              <div className="flex justify-between">
                <span>Utilization</span>
                <span className="text-sc-text tabular-nums">{health.percentUsed.toFixed(1)}%</span>
              </div>
            </div>
            {health.signals && (
              <div className="mt-3 pt-2 border-t border-sc-border space-y-1 text-[11px]">
                <div className="text-sc-dim flex items-center justify-between">
                  <span>Signals</span>
                  {health.dominant_signal && health.dominant_signal !== "tokens" && (
                    <span
                      className="text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded-full"
                      style={{
                        backgroundColor: `color-mix(in oklab, ${STATE_COLORS[health.state]} 18%, transparent)`,
                        color: STATE_COLORS[health.state],
                      }}
                      title="The signal driving the overall state"
                    >
                      driven by {health.dominant_signal.replace("_", " ")}
                    </span>
                  )}
                </div>
                <SignalRow name="Tokens" stats={health.signals.tokens} suffix="%" />
                <SignalRow
                  name="Tool density"
                  stats={health.signals.tool_density}
                  suffix="%"
                  detail={health.signals.tool_density.details ? `${health.signals.tool_density.details.n_with_tools}/${health.signals.tool_density.details.n_total} turns` : undefined}
                />
                <SignalRow
                  name="Self-correction"
                  stats={health.signals.self_correction}
                  suffix="%"
                  detail={health.signals.self_correction.details ? `${health.signals.self_correction.details.n_corrections}/${health.signals.self_correction.details.n_total} turns` : undefined}
                />
                {health.signals.drift ? (
                  <SignalRow
                    name="Topic drift"
                    stats={health.signals.drift}
                    suffix="%"
                    detail={health.signals.drift.details ? `${health.signals.drift.details.shared_words ?? 0} shared` : undefined}
                  />
                ) : (
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-sc-muted">
                      <span className="inline-block w-1.5 h-1.5 rounded-full bg-sc-dim" />
                      Topic drift
                    </span>
                    <span className="text-sc-dim text-[10px]">needs 2+ user turns</span>
                  </div>
                )}
              </div>
            )}
            <div className="mt-3 pt-2 border-t border-sc-border space-y-1 text-[11px]">
              <div className="text-sc-dim">Thresholds</div>
              <div className="flex items-center gap-2">
                <span className="inline-block w-2 h-2 rounded-full" style={{ backgroundColor: STATE_COLORS.green }} />
                <span className="text-sc-muted">Green &lt; {health.thresholds.green}%</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="inline-block w-2 h-2 rounded-full" style={{ backgroundColor: STATE_COLORS.yellow }} />
                <span className="text-sc-muted">Yellow {health.thresholds.green}-{health.thresholds.yellow}%</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="inline-block w-2 h-2 rounded-full" style={{ backgroundColor: STATE_COLORS.red }} />
                <span className="text-sc-muted">Red ≥ {health.thresholds.yellow}%</span>
              </div>
            </div>
            {health.state === "red" && onFork && (
              <div className="mt-3 pt-2 border-t border-sc-border">
                <button
                  onClick={() => { setOpen(false); onFork() }}
                  disabled={forking}
                  className="w-full px-3 py-2 rounded-lg text-xs font-medium bg-sc-accent/15 text-sc-accent border border-sc-accent/30 hover:bg-sc-accent/25 transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {forking ? "Summarizing…" : "Summarize and start fresh"}
                </button>
                <p className="text-[10px] text-sc-dim mt-1.5 leading-snug">
                  Compresses this chat into a summary and opens a new conversation with it as the first message.
                </p>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
