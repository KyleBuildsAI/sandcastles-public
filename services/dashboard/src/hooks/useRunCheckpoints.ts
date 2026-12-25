/**
 * useRunCheckpoints - polls workflow_run_checkpoints for a given run.
 *
 * Mirror of useRunInstances. Polls every 2s while any checkpoint row
 * is 'awaiting' (the run is paused at it), stops once everything has
 * been resumed or cancelled.
 *
 * Used by the Workflows page to paint __checkpoint onto the matching
 * CheckpointNode, which then renders the awaiting / resolved state
 * and surfaces a Continue button.
 */
import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"

export type CheckpointStatus = "awaiting" | "resumed" | "cancelled"

export interface RunCheckpointRow {
  id: string
  checkpoint_node_id: string
  status: CheckpointStatus
  upstream_snapshot: unknown
  paused_at: string | null
  resumed_at: string | null
  resumed_by: string | null
}

export interface RunCheckpointsResponse {
  checkpoints: RunCheckpointRow[]
}

function hasAwaiting(data: RunCheckpointsResponse | undefined): boolean {
  if (!data || data.checkpoints.length === 0) return false
  for (const cp of data.checkpoints) {
    if (cp.status === "awaiting") return true
  }
  return false
}

export function useRunCheckpoints(runId: string | null | undefined) {
  return useQuery<RunCheckpointsResponse>({
    queryKey: ["workflow-run-checkpoints", runId],
    queryFn: () => apiFetch<RunCheckpointsResponse>(`/v1/workflows/runs/${runId}/checkpoints`),
    enabled: !!runId,
    staleTime: 0,
    refetchInterval: (q) => (hasAwaiting(q.state.data) ? 2000 : false),
  })
}
