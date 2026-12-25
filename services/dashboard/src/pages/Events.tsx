import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Link } from "react-router-dom"
import { apiFetch } from "../lib/api"
import { Search, RefreshCw } from "../components/lucide"
import LoadingOrEmpty from "../components/LoadingOrEmpty"

interface LogEntry {
  id: string
  level: string
  component: string
  message: string
  task_id: string | null
  subtask_id: string | null
  metadata: Record<string, unknown>
  created_at: string
}

interface ComponentInfo {
  name: string
  count: number
}

const levelColors: Record<string, string> = {
  error: "text-red-400 bg-red-500/10",
  warn: "text-yellow-400 bg-yellow-500/10",
  info: "text-sc-accent bg-sc-accent/10",
  debug: "text-sc-dim bg-sc-dim/10",
}

type TimePreset = "1h" | "24h" | "7d" | "30d" | "all" | "custom"

const PRESET_DELTAS: Record<Exclude<TimePreset, "all" | "custom">, number> = {
  "1h": 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
}

// The System Events (log) viewer. Extracted so it can be embedded in the
// Observability page (Events and Observability's logs are the same data).
export function EventsPanel() {
  const [level, setLevelState] = useState("")
  const [component, setComponentState] = useState("")
  const [searchText, setSearchTextState] = useState("")
  const [taskId, setTaskIdState] = useState("")
  const [timePreset, setTimePresetState] = useState<TimePreset>("24h")
  const [customFrom, setCustomFromState] = useState("")
  const [customTo, setCustomToState] = useState("")
  const [page, setPage] = useState(0)
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const limit = 50

  // Wrapped setters that reset the page
  const setLevel = (v: string) => { setLevelState(v); setPage(0) }
  const setComponent = (v: string) => { setComponentState(v); setPage(0) }
  const setSearchText = (v: string) => { setSearchTextState(v); setPage(0) }
  const setTaskId = (v: string) => { setTaskIdState(v); setPage(0) }
  const setTimePreset = (v: TimePreset) => { setTimePresetState(v); setPage(0) }
  const setCustomFrom = (v: string) => { setCustomFromState(v); setPage(0) }
  const setCustomTo = (v: string) => { setCustomToState(v); setPage(0) }

  function computeTimeRange(): { from?: string; to?: string } {
    if (timePreset === "all") return {}
    if (timePreset === "custom") {
      return {
        from: customFrom ? new Date(customFrom).toISOString() : undefined,
        to: customTo ? new Date(customTo).toISOString() : undefined,
      }
    }
    const deltaMs = PRESET_DELTAS[timePreset]
    return { from: new Date(Date.now() - deltaMs).toISOString() }
  }

  const { from, to } = computeTimeRange()
  const params = new URLSearchParams()
  if (level) params.set("level", level)
  if (component) params.set("component", component)
  if (searchText) params.set("q", searchText)
  if (taskId) params.set("task_id", taskId)
  if (from) params.set("from", from)
  if (to) params.set("to", to)
  params.set("limit", String(limit))
  params.set("offset", String(page * limit))

  const { data, isLoading } = useQuery({
    // Key on the stable selection inputs, NOT the computed `from`/`to`: a
    // preset's `from` is `Date.now() - delta`, which changes every render and
    // would otherwise mutate the key → infinite refetch loop. `from`/`to` are
    // still recomputed each render and threaded into the request params below.
    queryKey: ["events", level, component, searchText, taskId, timePreset, customFrom, customTo, page],
    queryFn: () => apiFetch<{ entries: LogEntry[]; total: number }>(`/v1/logs?${params.toString()}`),
    refetchInterval: autoRefresh ? 5000 : false,
  })

  const { data: componentsData } = useQuery({
    queryKey: ["log-components"],
    queryFn: () => apiFetch<{ components: ComponentInfo[] }>("/v1/logs/components"),
  })

  const total = data?.total ?? 0
  const totalPages = Math.max(1, Math.ceil(total / limit))
  const entries = data?.entries ?? []

  function toggleExpanded(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function resetFilters() {
    setLevelState("")
    setComponentState("")
    setSearchTextState("")
    setTaskIdState("")
    setTimePresetState("24h")
    setCustomFromState("")
    setCustomToState("")
    setPage(0)
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-end gap-4">
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-sc-muted">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
            <RefreshCw size={12} className={autoRefresh ? "animate-spin text-sc-accent" : ""} />
            Auto-refresh (5s)
          </label>
          {data !== undefined ? (
            <span className="text-xs text-sc-dim">
              {total} {total === 1 ? "event" : "events"} · Page {page + 1} of {totalPages}
            </span>
          ) : (
            <span className="text-xs text-sc-dim">Loading…</span>
          )}
        </div>
      </div>

      {/* Filter bar */}
      <div className="p-3 rounded-lg border border-sc-border bg-sc-surface space-y-3">
        <div className="flex flex-wrap gap-2">
          <select
            value={level}
            onChange={(e) => setLevel(e.target.value)}
            className="bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-xs text-sc-text-secondary"
          >
            <option value="">All Severities</option>
            <option value="error">Error</option>
            <option value="warn">Warn</option>
            <option value="info">Info</option>
            <option value="debug">Debug</option>
          </select>

          <select
            value={component}
            onChange={(e) => setComponent(e.target.value)}
            className="bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-xs text-sc-text-secondary"
          >
            <option value="">All Components</option>
            {(componentsData?.components ?? []).map((c) => (
              <option key={c.name} value={c.name}>
                {c.name} ({c.count})
              </option>
            ))}
          </select>

          <div className="relative flex-1 min-w-[200px]">
            <Search size={14} className="absolute left-2 top-2 text-sc-dim" />
            <input
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="Search messages..."
              className="w-full bg-sc-elevated border border-sc-border-strong rounded pl-7 pr-2 py-1.5 text-xs text-sc-text-secondary"
            />
          </div>

          <input
            value={taskId}
            onChange={(e) => setTaskId(e.target.value)}
            placeholder="Task ID..."
            className="bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-xs text-sc-text-secondary w-44 font-mono"
          />

          <button
            onClick={resetFilters}
            className="px-2 py-1.5 rounded text-xs text-sc-muted hover:text-white"
          >
            Reset
          </button>
        </div>

        <div className="flex flex-wrap gap-1 items-center">
          <span className="text-xs text-sc-dim mr-2">Time:</span>
          {(["1h", "24h", "7d", "30d", "all", "custom"] as TimePreset[]).map((p) => (
            <button
              key={p}
              onClick={() => setTimePreset(p)}
              className={`px-2 py-1 rounded text-xs ${
                timePreset === p
                  ? "bg-sc-accent text-white"
                  : "bg-sc-elevated text-sc-muted hover:text-white"
              }`}
            >
              {p}
            </button>
          ))}
          {timePreset === "custom" && (
            <div className="flex items-center gap-2 ml-2">
              <input
                type="datetime-local"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                className="bg-sc-elevated border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-secondary"
              />
              <span className="text-xs text-sc-dim">→</span>
              <input
                type="datetime-local"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
                className="bg-sc-elevated border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-secondary"
              />
            </div>
          )}
        </div>
      </div>

      {/* Event feed */}
      <div className="rounded-lg border border-sc-border bg-sc-surface overflow-hidden">
        <LoadingOrEmpty isLoading={isLoading} isEmpty={entries.length === 0} emptyMessage="No events match these filters." onReset={resetFilters}>
          <div>
            {entries.map((e) => {
              const isExpanded = expanded.has(e.id)
              const ts = new Date(e.created_at)
              const time = ts.toLocaleTimeString()
              const fullTimestamp = ts.toLocaleString()
              return (
                <div key={e.id} className="border-b border-sc-border/50 last:border-b-0">
                  <button
                    onClick={() => toggleExpanded(e.id)}
                    className={`w-full flex items-center gap-3 py-2 px-3 text-left hover:bg-sc-elevated/50 ${
                      e.level === "error" ? "bg-red-500/5" : ""
                    }`}
                  >
                    <span title={fullTimestamp} className="text-xs text-sc-meta font-mono w-20 shrink-0">
                      {time}
                    </span>
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded uppercase font-medium shrink-0 ${
                        levelColors[e.level] ?? "text-sc-muted bg-sc-border-strong"
                      }`}
                    >
                      {e.level}
                    </span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-sc-elevated text-sc-muted shrink-0">
                      {e.component}
                    </span>
                    <span className="text-xs text-sc-text-secondary truncate flex-1">{e.message}</span>
                    {e.task_id && (
                      <span className="text-[10px] text-sc-meta font-mono shrink-0">
                        {e.task_id.slice(0, 8)}...
                      </span>
                    )}
                  </button>
                  {isExpanded && (
                    <div className="px-3 pb-3 pl-28 bg-sc-bg/50">
                      <div className="text-[10px] text-sc-dim mb-2">
                        Full timestamp: {fullTimestamp}
                      </div>
                      {e.task_id && (
                        <div className="mb-2">
                          <Link
                            to={`/tasks/${e.task_id}`}
                            className="text-sc-accent hover:underline text-xs"
                          >
                            View task →
                          </Link>
                          <span className="text-[10px] text-sc-meta font-mono ml-2">
                            {e.task_id}
                          </span>
                        </div>
                      )}
                      {e.subtask_id && (
                        <div className="mb-2 text-xs text-sc-dim">
                          Subtask: <span className="font-mono text-sc-muted">{e.subtask_id}</span>
                        </div>
                      )}
                      {e.metadata && Object.keys(e.metadata).length > 0 && (
                        <div>
                          <div className="text-[10px] text-sc-dim mb-1">Metadata</div>
                          <pre className="p-2 rounded bg-sc-bg border border-sc-border text-[10px] text-sc-muted font-mono whitespace-pre-wrap overflow-x-auto">
                            {JSON.stringify(e.metadata, null, 2)}
                          </pre>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </LoadingOrEmpty>
      </div>

      {/* Pagination */}
      {total > limit && (
        <div className="flex justify-center items-center gap-3">
          <button
            onClick={() => setPage(Math.max(0, page - 1))}
            disabled={page === 0}
            className="px-3 py-1.5 rounded text-xs bg-sc-elevated text-sc-text-secondary hover:bg-sc-border-strong disabled:opacity-30 disabled:cursor-not-allowed"
          >
            Prev
          </button>
          <span className="text-xs text-sc-dim">
            Page {page + 1} of {totalPages}
          </span>
          <button
            onClick={() => setPage(page + 1)}
            disabled={(page + 1) * limit >= total}
            className="px-3 py-1.5 rounded text-xs bg-sc-elevated text-sc-text-secondary hover:bg-sc-border-strong disabled:opacity-30 disabled:cursor-not-allowed"
          >
            Next
          </button>
        </div>
      )}
    </div>
  )
}

// Standalone page kept for direct links; the nav entry now lives inside
// Observability (System Events is the same log data).
export default function Events() {
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold text-white">System Events</h1>
      <EventsPanel />
    </div>
  )
}
