/**
 * useRunInstances - polls workflow_run_instances for a given run.
 *
 * Used by the Workflows page to paint per-element fan-out status onto
 * group nodes. Polling cadence mirrors the Prompt 03 spec: 2s while
 * any instance is still pending or running, off as soon as every
 * instance reaches a terminal state.
 *
 * The query is intentionally inert when runId is null/empty so opening
 * a workflow without triggering a run sends zero requests.
 */
import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"

export type RunInstanceStatus = "pending" | "running" | "succeeded" | "failed" | "skipped"

export interface RunInstanceRow {
  id: string
  group_node_id: string
  instance_index: number
  status: RunInstanceStatus
  input: unknown
  output: unknown
  error: string | null
  started_at: string | null
  completed_at: string | null
}

export interface RunInstancesResponse {
  instances: RunInstanceRow[]
}

function hasInFlight(data: RunInstancesResponse | undefined): boolean {
  if (!data || data.instances.length === 0) return false
  for (const inst of data.instances) {
    if (inst.status === "pending" || inst.status === "running") return true
  }
  return false
}

export function useRunInstances(runId: string | null | undefined) {
  return useQuery<RunInstancesResponse>({
    queryKey: ["workflow-run-instances", runId],
    queryFn: () => apiFetch<RunInstancesResponse>(`/v1/workflows/runs/${runId}/instances`),
    enabled: !!runId,
    staleTime: 0,
    refetchInterval: (q) => (hasInFlight(q.state.data) ? 2000 : false),
  })
}
