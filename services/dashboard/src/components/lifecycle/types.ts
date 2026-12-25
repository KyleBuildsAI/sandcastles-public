/**
 * Chapter 30 - shared TypeScript shapes for Plan Card / Todo / Activity
 * components. Mirrors the API contract returned by /v1/tasks/:id/plan-card
 * and the WS event payloads.
 */

export interface PlanCardStep {
  id: string
  description: string
  agent_type: string
  depends_on: string[]
  estimated_cost_min: number
  estimated_cost_max: number
}

export interface SensitiveOperation {
  operation: string
  tier: 1 | 2 | 3
  category: string
}

export interface PlanCardData {
  id: string
  task_id?: string
  summary: string
  steps: PlanCardStep[]
  estimated_cost_min: number | string
  estimated_cost_max: number | string
  estimated_duration_seconds_min: number
  estimated_duration_seconds_max: number
  external_resources: { domains?: string[]; tools?: string[] }
  sensitive_operations: SensitiveOperation[]
  output_format: string
  status: "pending_approval" | "approved" | "edited" | "rejected" | "superseded"
  best_effort_low_confidence?: boolean
}

export type TodoStatus = "pending" | "in_progress" | "completed" | "failed"

export interface TodoItem {
  id: string
  description: string
  agent_type?: string
  status: TodoStatus
  error?: string
  parallel_group?: string  // Set when multiple steps share a depends_on signature
}

export interface ActivityEntry {
  id: string
  timestamp: string
  agent: string
  action: string
  duration_ms?: number
  cost_usd?: number
  level: "info" | "warn" | "error"
  details?: Record<string, unknown>
}

export type TrustScope = "once" | "task" | "project" | "always"

export interface TrustPromptPayload {
  taskId: string
  callDescription: string
  scopeButtons?: TrustScope[]
  hardLimitTier?: 1 | 2 | 3
}
