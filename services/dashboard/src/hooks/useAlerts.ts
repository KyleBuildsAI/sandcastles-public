/**
 * useAlerts - polls /v1/kairos/alerts every 10s while the page is
 * mounted. Stops on unmount.
 *
 * Severity / acknowledged filters are applied server-side via query
 * params so the response is already trimmed to what the page renders.
 */
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"

export type AlertSeverity = "info" | "warn" | "critical"

export interface AlertRow {
  id: string
  detector_id: string
  dedupe_key: string
  severity: AlertSeverity
  title: string
  body: string | null
  context: unknown
  first_seen_at: string
  last_seen_at: string
  occurrence_count: number
  acknowledged_at: string | null
  acknowledged_by: string | null
  resolved_at: string | null
}

export interface AlertsResponse {
  alerts: AlertRow[]
}

export interface AlertsFilters {
  severity?: AlertSeverity | "all"
  acknowledged?: "all" | "true" | "false"
}

function buildParams(filters: AlertsFilters): string {
  const p = new URLSearchParams()
  if (filters.severity && filters.severity !== "all") p.set("severity", filters.severity)
  if (filters.acknowledged && filters.acknowledged !== "all") p.set("acknowledged", filters.acknowledged)
  const s = p.toString()
  return s ? `?${s}` : ""
}

export function useAlerts(filters: AlertsFilters = {}) {
  return useQuery<AlertsResponse>({
    queryKey: ["kairos-alerts", filters.severity ?? "all", filters.acknowledged ?? "all"],
    queryFn: () => apiFetch<AlertsResponse>(`/v1/kairos/alerts${buildParams(filters)}`),
    refetchInterval: 10_000,
    staleTime: 0,
  })
}

export function useAcknowledgeAlert() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => apiFetch<{ alert: AlertRow }>(
      `/v1/kairos/alerts/${id}/acknowledge`,
      { method: "POST" },
    ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["kairos-alerts"] })
    },
  })
}
