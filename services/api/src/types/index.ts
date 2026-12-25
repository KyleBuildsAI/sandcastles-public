export interface ChatRequest {
  message: string;
  model?: string;
  conversation_id?: string;
  assistant_id?: string;
  assistant?: string;
  /** "required" forces routing to local-only models with no cloud fallback;
   * "preferred" prefers local but allows cloud fallback. */
  privacy?: "required" | "preferred";
  /** Memory boundary (OpenClaw's main-session rule, SandCastles version):
   * "shared" marks surfaces other people can see (Discord channels, Telegram
   * groups). Shared scope builds the prompt WITHOUT core memory, personal
   * facts, or cross-conversation message recall so personal context can't
   * leak to strangers. Defaults to "private" (the dashboard). */
  context_scope?: "private" | "shared";
  /** "btw" runs a side-question against the existing conversation's
   * cached system prompt and inherited history without persisting the
   * exchange. Requires `conversation_id`. The /v1/chat route never wires
   * tools into chatCompletion in any mode, so the "no tools" guarantee
   * is structural, not flag-conditional. */
  mode?: "btw";
}

export interface ChatResponse {
  response: string;
  conversation_id: string;
  task_id: string;
  model_used: string;
  assistant_id: string;
  assistant_slug: string;
  tokens: {
    input: number;
    output: number;
  };
  latency_ms: number;
  /** True when the response was produced via mode: "btw" - the user
   * message and assistant response were NOT persisted to the messages
   * table. Interface layers should render with a visual marker. */
  ephemeral?: boolean;
}

export interface ErrorResponse {
  error: string;
  task_id?: string;
}

export interface HealthResponse {
  status: "ok" | "error";
  timestamp?: string;
  service?: string;
  error?: string;
}

export interface Task {
  id: string;
  status: string;
  input_message: string;
  output_message: string | null;
  model_used: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  latency_ms: number | null;
  error_details: Record<string, unknown> | null;
  created_at: Date;
  completed_at: Date | null;
  metadata: Record<string, unknown>;
}

export interface Conversation {
  id: string;
  title: string | null;
  created_at: Date;
  updated_at: Date;
  metadata: Record<string, unknown>;
}

export interface Message {
  id: string;
  conversation_id: string;
  task_id: string | null;
  role: "user" | "assistant" | "system";
  content: string;
  model_used: string | null;
  tokens_used: number | null;
  created_at: Date;
}

export interface Assistant {
  id: string;
  name: string;
  slug: string;
  description: string;
  system_prompt: string;
  model: string;
  temperature: number;
  max_tokens: number;
  is_default: boolean;
  routing_tier: string;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
  metadata: Record<string, unknown>;
}

export interface AssistantListItem {
  id: string;
  name: string;
  slug: string;
  description: string;
  model: string;
  is_default: boolean;
  enabled: boolean;
  routing_tier: string;
  avatar_url?: string | null;
}

export interface SubtaskPlan {
  key: string;
  description: string;
  assistant: string;
  depends_on: string[];
  approval: {
    tier: 1 | 2 | 3;
    category: string;
    reason: string;
  } | null;
}

export interface ExecutionPlan {
  reasoning: string;
  subtasks: SubtaskPlan[];
}

export interface Subtask {
  id: string;
  task_id: string;
  key: string;
  description: string;
  assistant_id: string | null;
  status: string;
  depends_on: string[];
  input_context: Record<string, unknown>;
  output: string | null;
  model_used: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  latency_ms: number | null;
  attempt: number;
  error_details: Record<string, unknown> | null;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
}

export interface Approval {
  id: string;
  subtask_id: string;
  tier: 1 | 2 | 3;
  category: string;
  summary: string;
  status: "pending" | "approved" | "rejected";
  pin_required: boolean;
  created_at: Date;
  resolved_at: Date | null;
}

export interface TaskSubmitRequest {
  message: string;
  assistant?: string;
  model?: string;
  conversation_id?: string;
}

export interface TaskSubmitResponse {
  task_id: string;
  status: string;
  conversation_id: string;
  message: string;
}

export interface TaskStatusResponse {
  id: string;
  status: string;
  is_orchestrated: boolean;
  message: string;
  plan: ExecutionPlan | null;
  subtasks: Array<{
    key: string;
    description: string;
    assistant_slug: string;
    status: string;
    output: string | null;
    depends_on: string[];
    latency_ms: number | null;
  }>;
  result: string | null;
  approval_pending: {
    id: string;
    tier: number;
    category: string;
    summary: string;
    pin_required: boolean;
  } | null;
  conversation_id: string;
  model_used: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface LoginRequest {
  pin: string;
}

export interface LoginResponse {
  token: string;
  expires_in: string;
}

export interface TokenVerifyResponse {
  valid: boolean;
  expires_at: string;
}

export interface WsEvent {
  type:
    | "voice_job_update"
    | "voice_job_output"
    | "task_update"
    | "subtask_update"
    | "approval_request"
    | "task_complete"
    | "task_failed"
    | "workstation_availability"
    // Chapter 30 - five-phase task lifecycle + scoped trust system.
    // Naming kept in the codebase's existing snake_case convention
    // (per discovery: docs/chapter-30/01-discovery.md §9).
    | "task_phase_changed"
    | "clarification_questions_ready"
    | "plan_card_ready"
    | "todo_updated"
    | "activity_entry"
    | "trust_prompt_required"
    // v1.4.0 - agent reliability hardening.
    // task_blocked: emitted alongside task_phase_changed when newPhase
    //   is "blocked"; carries the BlockedReport (see lib/lifecycle.ts).
    //   Distinct event so surfaces can render a "Resume" CTA without
    //   parsing every phase change.
    | "task_blocked"
    // Sandy live-narration (Piece Live-Narrate). Server-pushed spoken
    // milestone for an in-flight Sandy-voice task; the client speaks
    // it via a Web Speech side channel. Type-only union member - no
    // /ws transport logic changes.
    | "narrate"
    // Deep Thought deliberation engine (migration 153): live journal
    // progress while a session thinks, and a completion signal when
    // the composed answer is ready. task_id carries the session id.
    | "deep_thought_progress"
    | "deep_thought_complete";
  task_id: string;
  data: Record<string, unknown>;
  timestamp: string;
}

// ===========================================================================
// Widgets (Migration 105): AI-authored mini-apps - a sandboxed UI + Postgres
// state + capability bindings, invokable as a Tool. See routes/widgets.ts and
// lib/tools/widget-invoke.ts. v1 ships Tier A (static UI) and Tier B
// (scheduled); Tier C (Docker) is a later phase.
// ===========================================================================

export type WidgetTier = "A" | "B" | "C";

/** A JSON-Schema object describing a widget's invoke() inputs. Shape-compatible
 *  with ToolDefinition.parameters (Record<string, unknown>) so it can be fed
 *  straight into a synthesized tool definition without conversion. */
export interface WidgetInputsSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
}

/** A single capability the widget is allowed to use. v1 STORES these but does
 *  not execute them; full capability execution is a later phase. */
export interface WidgetCapabilityBinding {
  /** registry tool name this widget may call, e.g. "web_search". */
  tool: string;
  /** optional human note shown in the UI; not load-bearing in v1. */
  note?: string;
}

/** Phase 3: how an agentic widget acts when invoked. Presence of `instructions`
 *  flips a widget from the static input-merge path to a bounded agent loop that
 *  runs its safe capabilities and writes results back to its own state. */
export interface WidgetBehavior {
  /** System prompt for the widget's reasoning loop. */
  instructions: string;
  /** Optional model override (e.g. "claude-opus"); defaults to the frontier tier. */
  model?: string;
  temperature?: number;
  maxTokens?: number;
}

export interface WidgetManifest {
  tier: WidgetTier;
  /** JSON-schema for invoke() inputs; drives the synthesized ToolDefinition. */
  inputs: WidgetInputsSchema;
  /** Tools the widget may call during capability execution. Restricted to the
   *  read-only SAFE_WIDGET_TOOLS allowlist (see lib/widgets/capabilities.ts). */
  capabilities?: WidgetCapabilityBinding[];
  /** When present (with instructions), invoking the widget runs a bounded agent
   *  loop over its safe capabilities instead of merely merging inputs into state. */
  behavior?: WidgetBehavior;
  /** Tier C only: serve ui_html verbatim, skipping {{path}} interpolation.
   *  App-class widgets (large inline-JS apps) opt in so the interpolator can
   *  never destroy {{word}}-shaped sequences in their source. */
  raw_html?: boolean;
  /** Tier C only: serve with the CDN CSP profile (script/style from https:,
   *  connect to https: plus localhost) so the page can load libraries via CDN
   *  importmaps (e.g. three.js) and call a local dev endpoint. Off = the strict
   *  inline-only CSP. The null-origin sandbox isolation applies either way. */
  allow_cdn?: boolean;
}

export interface Widget {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  tier: WidgetTier;
  ui_html: string;
  manifest: WidgetManifest;
  state: Record<string, unknown>;
  project_id: string | null;
  enabled: boolean;
  /** When set, the widget is archived (shelved): hidden from the default grid
   *  but preserved and restorable. NULL = active. Orthogonal to `enabled`. */
  archived_at: string | null;
  /** Privileged tool names a human granted this widget (Phase 5). */
  privileged_approved: string[];
  created_at: string;
  updated_at: string;
}

/** List projection. Omits the ui_html / state / manifest payloads. */
export interface WidgetListItem {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  tier: WidgetTier;
  enabled: boolean;
  /** When set, the widget is archived (hidden from the default grid). */
  archived_at: string | null;
  project_id: string | null;
  updated_at: string;
}

/** Create/update payload accepted by POST/PUT /v1/widgets. */
export interface WidgetInput {
  name?: string;
  slug?: string;
  description?: string | null;
  tier?: WidgetTier;
  ui_html?: string;
  manifest?: WidgetManifest;
  project_id?: string | null;
  enabled?: boolean;
  /** Privileged tool names to grant a hand-authored widget (subset of its declared privileged caps). */
  privileged_approved?: string[];
}
