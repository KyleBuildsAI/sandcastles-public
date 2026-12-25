/**
 * SandCastles chat runtime - manages conversation state and API calls.
 *
 * Buffered POST /v1/chat. Supports model override and feedback submission.
 * Follow-up: add SSE streaming for progressive tokens.
 */

import { apiFetch } from "../lib/api";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  model_used?: string | null;
  assistant_slug?: string | null;
  tokens?: { input: number; output: number };
  latency_ms?: number;
  created_at: string;
  feedback?: "up" | "down" | null;
  /** Privacy tier the message was processed under.
   *  'cloud'  → routed via cloud LLM (UI label "Standard")
   *  'local'  → routed to local workstation only (UI label "Private") */
  privacy_tier?: "cloud" | "local";
  /** Flow refinement metadata, attached to the user message that was refined. */
  flow?: FlowMeta | null;
  /** True when the exchange was a /btw side-question - not persisted to
   *  the messages table on the server. Renderer marks these visually. */
  ephemeral?: boolean;
  /** Attachment cards rendered inside the message bubble. Populated
   *  by the conversations/messages route via message_attachments. */
  attachments?: Array<{
    id: string;
    original_filename: string;
    mime_type: string;
    size_bytes: number;
    status?: string;
  }>;
}

export interface FlowMeta {
  refined: boolean;
  prompt: string;
  original_prompt: string;
  rewritten_prompt: string | null;
  skipped: boolean;
  skip_reason?: string;
  fallback: boolean;
  fallback_reason?: string;
  retried: boolean;
  captured_all_details_first: boolean | null;
  captured_all_details_second: boolean | null;
  missing_or_uncertain: string[] | null;
  latency_ms: number;
  cost_usd: number;
}

export async function refineWithFlow(prompt: string): Promise<FlowMeta> {
  return apiFetch<FlowMeta>("/v1/chat/flow-refine", {
    method: "POST",
    body: JSON.stringify({ prompt }),
  });
}

interface SandCastlesChatResponse {
  response: string;
  conversation_id: string;
  task_id: string;
  model_used: string;
  assistant_id: string;
  assistant_slug: string;
  tokens: { input: number; output: number };
  latency_ms: number;
  ephemeral?: boolean;
}

export interface SendMessageResult {
  message: ChatMessage;
  conversationId: string;
}

/**
 * Send a message to the SandCastles chat API.
 * Pass model="auto" or omit to use the routing engine's default.
 * Pass a specific model name (e.g. "claude-opus") to override routing.
 */
export async function sendMessage(
  text: string,
  opts: {
    assistant?: string;
    conversationId?: string;
    model?: string;
    skill?: string;
    project?: string;
    /** "required" pins the request to the local workstation (UI label
     *  "Private"); "preferred" / undefined leaves the routing engine free
     *  to use cloud (UI label "Standard"). */
    privacy?: "required" | "preferred";
    /** "btw" runs an ephemeral side-question against the existing
     *  conversation. Requires conversationId. Not persisted server-side. */
    mode?: "btw";
    /** File ids returned by /v1/files/upload - linked to the user
     *  message via message_attachments and injected as a system
     *  context block before the LLM call. */
    attachmentIds?: string[];
    /** Intelligence/reasoning level for reasoning-capable models. Sent as
     *  `effort`; the server ignores it for non-reasoning models. */
    effort?: "low" | "medium" | "high" | "max";
    signal?: AbortSignal;
  } = {},
): Promise<SendMessageResult> {
  const body: Record<string, unknown> = {
    message: text,
    assistant: opts.assistant,
    conversation_id: opts.conversationId,
  };
  if (opts.model && opts.model !== "auto") body.model = opts.model;
  if (opts.skill) body.skill = opts.skill;
  if (opts.project) body.project = opts.project;
  if (opts.privacy) body.privacy = opts.privacy;
  if (opts.mode) body.mode = opts.mode;
  if (opts.effort) body.effort = opts.effort;
  if (opts.attachmentIds && opts.attachmentIds.length > 0) body.attachment_ids = opts.attachmentIds;

  const res = await apiFetch<SandCastlesChatResponse>("/v1/chat", {
    method: "POST",
    body: JSON.stringify(body),
    signal: opts.signal,
  });

  return {
    message: {
      id: res.task_id || `btw-${Date.now()}`,
      role: "assistant",
      content: res.response,
      model_used: res.model_used,
      assistant_slug: res.assistant_slug,
      tokens: res.tokens,
      latency_ms: res.latency_ms,
      created_at: new Date().toISOString(),
      privacy_tier: opts.privacy === "required" ? "local" : "cloud",
      ephemeral: res.ephemeral === true,
    },
    conversationId: res.conversation_id,
  };
}

/** Load messages for an existing conversation. */
export async function loadConversationMessages(
  conversationId: string,
): Promise<ChatMessage[]> {
  const res = await apiFetch<{ messages: ChatMessage[] }>(
    `/v1/conversations/${conversationId}/messages`,
  );
  return res.messages;
}

/** Submit thumbs up/down feedback on a message. */
export async function submitFeedback(
  messageId: string,
  rating: "up" | "down",
  opts?: { note?: string; task_id?: string; model_used?: string; assistant_slug?: string },
): Promise<void> {
  await apiFetch("/v1/messages/" + messageId + "/feedback", {
    method: "POST",
    body: JSON.stringify({
      rating,
      note: opts?.note,
      task_id: opts?.task_id,
      model_used: opts?.model_used,
      assistant_slug: opts?.assistant_slug,
    }),
  });
}
