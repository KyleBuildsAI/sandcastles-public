/**
 * Right-pane activity feed. Default state: collapsed showing newest
 * 3-5 entries (§A.5). Click to expand the full stream.
 *
 * Color-coded per §A.5: blue for normal, orange for retries, red for
 * failures.
 */
import { useState } from "react"
import { ChevronDown, ChevronRight, Clock, DollarSign } from "../../components/lucide"
import type { ActivityEntry } from "./types"

interface Props {
  entries: ActivityEntry[]
}

const COLLAPSED_LIMIT = 5

export default function ActivityFeed({ entries }: Props) {
  const [expanded, setExpanded] = useState(false)
  const visible = expanded ? entries : entries.slice(-COLLAPSED_LIMIT)
  const hidden = entries.length - visible.length

  return (
    <div className="flex flex-col bg-sc-surface border border-sc-border rounded-xl overflow-hidden h-full">
      <header className="px-3 py-2 border-b border-sc-border flex items-center justify-between">
        <span className="text-[10px] uppercase tracking-wider text-sc-dim">Activity feed</span>
        <button
          onClick={() => setExpanded((v) => !v)}
          className="text-[10px] text-sc-dim hover:text-sc-text-secondary inline-flex items-center gap-1"
        >
          {expanded ? <><ChevronDown size={10} /> collapse</> : <><ChevronRight size={10} /> expand</>}
        </button>
      </header>
      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        {entries.length === 0 && (
          <p className="text-[11px] text-sc-meta italic px-1 py-1">No activity yet.</p>
        )}
        {!expanded && hidden > 0 && (
          <button
            onClick={() => setExpanded(true)}
            className="block w-full text-left text-[10px] text-sc-dim hover:text-sc-text-secondary px-1 py-1"
          >
            ⌃ {hidden} earlier {hidden === 1 ? "entry" : "entries"} (click to expand)
          </button>
        )}
        {visible.map((e) => (
          <div
            key={e.id}
            className={`text-[11px] rounded px-2 py-1.5 ${
              e.level === "error" ? "bg-red-500/10 text-red-300" :
              e.level === "warn"  ? "bg-orange-500/10 text-orange-300" :
                                    "bg-sc-elevated/40 text-sc-text-secondary"
            }`}
          >
            <div className="flex items-center gap-2">
              <span className="font-mono text-sc-dim shrink-0">{new Date(e.timestamp).toLocaleTimeString()}</span>
              <span className="font-medium shrink-0">{e.agent}</span>
              <span className="text-sc-muted truncate flex-1">{e.action}</span>
            </div>
            {(e.duration_ms !== undefined || e.cost_usd !== undefined) && (
              <div className="flex items-center gap-3 text-[10px] text-sc-dim mt-0.5 ml-1">
                {e.duration_ms !== undefined && (
                  <span className="inline-flex items-center gap-1"><Clock size={9} /> {(e.duration_ms / 1000).toFixed(2)}s</span>
                )}
                {e.cost_usd !== undefined && e.cost_usd > 0 && (
                  <span className="inline-flex items-center gap-1"><DollarSign size={9} /> ${e.cost_usd.toFixed(4)}</span>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
