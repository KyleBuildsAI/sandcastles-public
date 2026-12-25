// M14: Typed API response interfaces. Replaces Record<string, unknown> casts
// throughout the dashboard. These mirror the shapes returned by the API.

export interface Task {
  id: string
  status: string
  message: string
  is_orchestrated: boolean
  plan: unknown
  result: string | null
  model_used: string | null
  error_details: Record<string, unknown> | null
  created_at: string
  completed_at: string | null
  assistant_id: string | null
  schedule_id: string | null
}

export interface Subtask {
  key: string
  description: string
  assistant_slug: string | null
  status: string
  output: string | null
  depends_on: string[]
  latency_ms: number | null
  model_used: string | null
}

export interface TaskDetail extends Task {
  subtasks: Subtask[]
  conversation_id: string | null
  approval_pending: {
    id: string
    tier: number
    category: string
    summary: string
    pin_required: boolean
  } | null
}

export interface AssistantListItem {
  id: string
  name: string
  slug: string
  description: string
  model: string
  is_default: boolean
  favorite: boolean
  enabled: boolean
  routing_tier: string
}

export interface TaskListResponse {
  tasks: Task[]
  total: number
}
