/**
 * GroupNode - labeled container that holds child nodes AND, during a
 * run, renders one row per array element with live status.
 *
 * Pre-run / no instances: empty body (Prompt 01 behavior unchanged) -
 * xyflow places parented children there via parentId. Footer shows
 * concurrency + inputArrayPath display.
 *
 * Has runId + no instances yet: "Waiting for upstream array…" line in
 * sc-muted. Happens for the brief window after a run starts but
 * before the executor reaches the group.
 *
 * Has instances: rows replace the empty body. Header summary tracks
 * progress. Failed rows show truncated error inline.
 *
 * State machine visual (per spec):
 *   pending    → sc-dim,    Circle
 *   running    → sc-verb-cyan + animate-pulse, Loader2 spinning
 *   succeeded  → sc-completion, CheckCircle2
 *   failed     → sc-error, XCircle, truncated error below
 *   skipped    → sc-muted, MinusCircle, strikethrough
 *
 * The page (Workflows.tsx) paints data.__instances via the existing
 * "page reads run state, page writes onto node.data" pattern. This
 * component stays pure-data so xyflow can memoize it cleanly.
 *
 * Pointer-events-none on the row container so xyflow's group selection
 * still works on the surrounding card. Rows have no interactions this
 * round (no retry button, no row click).
 */
import { memo } from "react"
import { Layers, Circle, Loader2, CheckCircle2, XCircle, MinusCircle, RotateCcw } from "../../components/lucide"
import type { RunInstanceRow, RunInstanceStatus } from "../../hooks/useRunInstances"

// TODO(brain): NodeResizer in a follow-up so the user can grow/shrink
// the container interactively. Available in @xyflow/react v12 but kept
// out of this round to hold scope tight.
//
// TODO(brain): inline label editing (single-click). Today the label is
// read-only on the card and edited via NodeInspector - same pattern
// every other node uses.
//
// TODO(brain): per-instance retry button - Prompt 05. Will live as a
// tiny button at the right edge of failed rows; click POSTs to a new
// /v1/workflows/runs/:runId/instances/:idx/retry endpoint that re-
// runs that subgraph branch with the same input element.
//
// TODO(brain): per-child-node trace inside an instance row. Likely a
// chevron that expands to show each child node's status during that
// instance - needs the workflow_node_runs.instance_id column the
// Prompt 02 TODO already noted.

function previewInput(v: unknown): string {
  if (v == null) return "-"
  if (typeof v === "string") return v.length > 60 ? v.slice(0, 60) + "…" : v
  try {
    const s = JSON.stringify(v)
    return s.length > 60 ? s.slice(0, 60) + "…" : s
  } catch {
    return String(v)
  }
}

function StatusGlyph({ status }: { status: RunInstanceStatus }) {
  switch (status) {
    case "pending":   return <Circle size={14} className="text-sc-dim" />
    case "running":   return <Loader2 size={14} className="text-sc-verb-cyan animate-spin" />
    case "succeeded": return <CheckCircle2 size={14} className="text-sc-completion" />
    case "failed":    return <XCircle size={14} className="text-sc-error" />
    case "skipped":   return <MinusCircle size={14} className="text-sc-muted" />
  }
}

function rowToneClass(status: RunInstanceStatus): string {
  switch (status) {
    case "pending":   return "text-sc-dim"
    case "running":   return "text-sc-text bg-cyan-500/[0.06] animate-pulse"
    case "succeeded": return "text-sc-text"
    case "failed":    return "text-sc-text"
    case "skipped":   return "text-sc-muted line-through"
  }
}

function GroupNode({ data, selected }: { data: Record<string, unknown>; selected?: boolean }) {
  const label = (data.label as string) ?? "Group"
  const concurrency = typeof data.concurrency === "number" ? data.concurrency : 1
  const inputArrayPath = typeof data.inputArrayPath === "string" ? data.inputArrayPath : null
  const ring = selected ? "ring-2 ring-sc-accent/60" : ""

  // __instances = undefined  → no run, render Prompt 01 empty body.
  // __instances = []         → run active, executor hasn't reached this group yet.
  // __instances = [...]      → render row list + header summary.
  const instances = data.__instances as RunInstanceRow[] | undefined
  // Retry plumbing - page paints these onto the group's data when a
  // run is active. retry(instanceId) fires the mutation; busyId is
  // the row the user just clicked on so it can render its spinner
  // without making the whole row list look "in flight".
  const retry = data.__retry as ((instanceId: string) => void) | undefined
  const retryBusyId = (data.__retry_busy_id as string | null) ?? null

  // Header summary: "X / N complete · K failed". Count succeeded +
  // failed + skipped as terminal; pending + running are in-flight.
  const total = instances?.length ?? 0
  const succeeded = instances?.filter((i) => i.status === "succeeded").length ?? 0
  const failed = instances?.filter((i) => i.status === "failed").length ?? 0
  const skipped = instances?.filter((i) => i.status === "skipped").length ?? 0
  const complete = succeeded + failed + skipped

  return (
    <div
      className={`relative rounded-lg border border-sc-border-strong border-l-2 border-l-amber-400/70 bg-sc-surface/40 ${ring} shadow-lg cursor-pointer flex flex-col`}
      style={{ minWidth: 320, minHeight: 200, width: "100%", height: "100%" }}
    >
      {/* Header - label + group icon + (when run active) progress summary. */}
      <div className="flex items-center gap-2 px-3 py-1.5 border-b border-sc-border bg-sc-surface/60 rounded-t-lg">
        <Layers size={14} className="text-amber-400" />
        <div className="flex-1 min-w-0">
          <div className="text-xs font-medium text-sc-text truncate">{label}</div>
          <div className="text-[9px] text-sc-dim">group</div>
        </div>
        {instances !== undefined && (
          <div className="text-[10px] tabular-nums text-sc-muted whitespace-nowrap">
            {complete} / {total} complete
            {failed > 0 && <span className="text-sc-error"> · {failed} failed</span>}
          </div>
        )}
      </div>

      {/* Body - three modes:
          (1) instances === undefined → Prompt 01 empty space (children
              placed by xyflow render here).
          (2) instances === [] → "Waiting for upstream array…" line.
          (3) instances.length > 0 → scrollable row list.
          pointer-events-none on the row container so the surrounding
          card still receives xyflow selection clicks. */}
      {instances === undefined && <div className="flex-1" />}
      {instances !== undefined && instances.length === 0 && (
        <div className="flex-1 flex items-center justify-center px-3 text-[11px] italic text-sc-muted">
          Waiting for upstream array…
        </div>
      )}
      {instances !== undefined && instances.length > 0 && (
        <div className="flex-1 overflow-y-auto pointer-events-none">
          {instances.map((inst) => (
            <div
              key={inst.id}
              className={`flex items-start gap-2 px-3 py-1.5 text-[11px] border-b border-sc-border/50 last:border-b-0 ${rowToneClass(inst.status)}`}
            >
              <div className="w-5 flex items-center justify-center pt-0.5 shrink-0">
                <StatusGlyph status={inst.status} />
              </div>
              <div className="w-8 font-mono text-[10px] text-sc-dim pt-0.5 shrink-0">
                #{inst.instance_index}
              </div>
              <div className="flex-1 min-w-0">
                <div className="truncate">{previewInput(inst.input)}</div>
                {inst.status === "failed" && inst.error && (
                  <div className="truncate text-[10px] text-sc-error mt-0.5" title={inst.error}>
                    {inst.error.length > 80 ? inst.error.slice(0, 80) + "…" : inst.error}
                  </div>
                )}
              </div>
              {/* Retry button - only on failed rows when the page has
                  painted a retry closure. pointer-events-auto opts
                  back into clicks (the row container is pointer-
                  events-none so xyflow keeps group selection).
                  stopPropagation prevents the click from selecting
                  the parent group as a side effect. */}
              {inst.status === "failed" && retry && (
                <button
                  onClick={(e) => { e.stopPropagation(); retry(inst.id) }}
                  disabled={retryBusyId === inst.id}
                  title="Retry this instance"
                  className="pointer-events-auto p-1 rounded text-sc-muted hover:text-sc-text hover:bg-sc-elevated disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
                >
                  {retryBusyId === inst.id
                    ? <Loader2 size={12} className="animate-spin" />
                    : <RotateCcw size={12} />}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Footer - config display, unchanged from Prompt 01. */}
      <div className="px-3 py-1 border-t border-sc-border bg-sc-surface/60 rounded-b-lg flex items-center justify-between gap-2 text-[9px] text-sc-dim">
        <span>concurrency: <span className="text-sc-muted">{concurrency}</span></span>
        <span className="truncate">
          {inputArrayPath ? <>input: <span className="text-sc-muted">{inputArrayPath}</span></> : <span className="italic">no input array</span>}
        </span>
      </div>
    </div>
  )
}
GroupNode.displayName = "GroupNode"

export default memo(GroupNode)
