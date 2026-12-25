import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import type { TaskDetail, TaskListResponse, AssistantListItem } from "../types/api"

interface TaskFilters {
  status?: string
  orchestrated?: string
  limit?: number
  offset?: number
}

function buildParams(filters?: TaskFilters): string {
  const p = new URLSearchParams()
  if (filters?.status) p.set("status", filters.status)
  if (filters?.orchestrated) p.set("orchestrated", filters.orchestrated)
  p.set("limit", String(filters?.limit ?? 20))
  p.set("offset", String(filters?.offset ?? 0))
  return p.toString()
}

export function useStatus() {
  return useQuery({ queryKey: ["status"], queryFn: () => apiFetch<Record<string, unknown>>("/v1/status"), refetchInterval: 30000 })
}

export function useAssistants() {
  return useQuery({ queryKey: ["assistants"], queryFn: () => apiFetch<{ assistants: AssistantListItem[] }>("/v1/assistants") })
}

export function useTasks(filters?: TaskFilters) {
  return useQuery({ queryKey: ["tasks", filters], queryFn: () => apiFetch<TaskListResponse>(`/v1/tasks?${buildParams(filters)}`) })
}

// M15: Stop polling once a task reaches a terminal state (completed/failed/cancelled).
export function useTask(id: string) {
  return useQuery({
    queryKey: ["task", id],
    queryFn: () => apiFetch<TaskDetail>(`/v1/tasks/${id}`),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (status === "completed" || status === "failed" || status === "cancelled") return false;
      return 3000;
    },
    enabled: !!id,
  })
}

export function useSubmitTask() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (data: { message: string; assistant?: string }) => apiFetch<{ task_id: string }>("/v1/tasks", { method: "POST", body: JSON.stringify(data) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["tasks"] }) },
  })
}

export function useChat() {
  return useMutation({
    mutationFn: (data: { message: string; assistant?: string; conversation_id?: string }) => apiFetch<Record<string, unknown>>("/v1/chat", { method: "POST", body: JSON.stringify(data) }),
  })
}

export function useResolveApproval() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (data: { id: string; decision: "approved" | "rejected"; pin?: string }) => apiFetch<Record<string, unknown>>(`/v1/approvals/${data.id}`, { method: "POST", body: JSON.stringify({ decision: data.decision, pin: data.pin }) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["task"] }) },
  })
}
