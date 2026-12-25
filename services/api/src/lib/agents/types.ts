export type AgentRunStatus = "pending" | "running" | "paused" | "completed" | "failed" | "cancelled" | "awaiting_input";
export type StepPhase = "think" | "act" | "observe" | "replan";
export type StepStatus = "pending" | "running" | "completed" | "failed" | "skipped";

export interface AgentDefinition {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  system_prompt: string;
  goal_template: string | null;
  assistant_id: string;
  model: string | null;
  max_iterations: number;
  max_cost_usd: number;
  timeout_minutes: number;
  tools: string[];
  config: Record<string, unknown>;
  is_template: boolean;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface AgentRun {
  id: string;
  agent_id: string;
  task_id: string | null;
  goal: string;
  status: AgentRunStatus;
  current_step: number;
  total_steps: number;
  plan: AgentPlan | null;
  result: string | null;
  error: string | null;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  context: Record<string, unknown>;
  // v1.4.2 - per-run wall-clock cap in seconds. NULL means no cap
  // (legacy rows; pre-migration-051 runs). New runs always have a
  // value populated at creation; range [300, 14400] enforced at the
  // DB layer.
  max_duration_seconds: number | null;
  // Per-run overrides of agent.max_iterations / agent.max_cost_usd.
  // NULL means "use agent default" - the runner's effectiveCaps()
  // resolves the precedence: per-run override → agent default.
  max_iterations: number | null;
  max_cost_usd: number | null;
  // Migration 062 - pause-aware active runtime accounting. Cumulative
  // seconds the run spent in paused/awaiting_input. The duration
  // guard subtracts this from wall-clock so user-pause time doesn't
  // consume the budget.
  total_paused_seconds: number;
  started_at: string | null;
  paused_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentStep {
  id: string;
  run_id: string;
  step_number: number;
  phase: StepPhase;
  thought: string | null;
  action: AgentAction | null;
  observation: string | null;
  plan_diff: Record<string, unknown> | null;
  status: StepStatus;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  duration_ms: number | null;
  error: string | null;
  created_at: string;
  // Migration 064 - per-step active model + fallback flag. NULL/false
  // for non-LLM steps (act/observe) and legacy rows.
  model: string | null;
  fallback_used: boolean;
}

export interface AgentPlan {
  goal: string;
  items: PlanItem[];
  reasoning: string;
}

export interface PlanItem {
  key: string;
  description: string;
  status: "todo" | "in_progress" | "done" | "failed" | "skipped";
  result?: string;
}

export interface AgentAction {
  type: "tool_call" | "subtask" | "message_user" | "complete" | "fail";
  tool?: string;
  args?: Record<string, unknown>;
  subtask?: { assistant: string; prompt: string };
  message?: string;
  result?: string;
}

export interface AgentEvent {
  run_id: string;
  type: "step_started" | "step_completed" | "thought" | "action" | "observation"
      | "plan_updated" | "status_changed" | "error" | "cost_update" | "completed";
  data: Record<string, unknown>;
  timestamp: string;
}
