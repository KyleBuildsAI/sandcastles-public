/**
 * Conversation summarizer.
 *
 * IMPORTANT - frozen-snapshot rule:
 *   The act of WRITING a summary MUST NOT call invalidateSessionPrompt.
 *   The compression-boundary EVENT (Layer 12) is one of the six allowed
 *   triggers, but it is invoked from the chat route at the moment the
 *   running prompt crosses the boundary - not from inside this module.
 *   See lib/prompt/system-prompt-cache.ts for the full rule set.
 */
import { chatCompletion } from "../llm.js";
import { estimateTextTokens } from "../token-estimate.js";
import { query } from "../db.js";
import { taskQueue } from "../queue.js";
import { invalidateSessionPrompt } from "../prompt/system-prompt-cache.js";
import { logEvent } from "../observability/logger.js";
import { scanMemoryContent, toLogPayload, scanRetrievedMemory } from "../security/memory-scanner.js";

const SUMMARY_THRESHOLD = parseInt(process.env.CONVERSATION_SUMMARY_THRESHOLD ?? "30", 10);

export async function summarizeConversation(
  conversationId: string,
  messages: Array<{ role: string; content: string; created_at: Date }>,
  opts?: { privacy?: "required" | "preferred" }
): Promise<string> {
  const text = messages.map((m) => `${m.role}: ${m.content}`).join("\n\n");
  const userText = text.slice(0, 6000);
  // Conservative prefill estimate (user text + ~50 tokens for the fixed system
  // prompt) so the nano-tier routing rule can gate on size. Uses the same
  // estimator as the nano guard so gate and guard agree; CJK counts ~1 tok/char,
  // which correctly keeps large non-Latin summaries off nano.
  const inputTokenEstimate = estimateTextTokens(userText) + 50;

  const response = await chatCompletion(
    [
      { role: "system", content: "Summarize this conversation history into key points. Be concise. Focus on decisions, facts, and context that would be useful for continuing the conversation." },
      { role: "user", content: userText },
    ],
    undefined,
    {
      routingContext: { assistantTier: "fast", context: "summarization", privacy: opts?.privacy, inputTokenEstimate },
      maxTokens: 1024,
      temperature: 0.2,
      privacy: opts?.privacy,
    }
  );

  const start = messages[0].created_at;
  const end = messages[messages.length - 1].created_at;
  const privacyTier = opts?.privacy === "required" ? "local" : "cloud";

  // Summaries land in the recall tier (memory_summaries) and surface as
  // context to future sessions - same risk surface as core_memory. Scan
  // before persisting; agent-tier writer.
  const scan = scanMemoryContent(response.content, { writer: "agent" });
  if (scan.verdict === "reject") {
    logEvent("warn", "memory", "memory_scan_rejected", { metadata: toLogPayload(scan, "agent", "memory_summaries", conversationId) });
    // Do not persist a rejected summary; return the LLM output to the
    // immediate caller without writing it to the recall tier.
    return response.content;
  }
  if (scan.findings.length > 0) {
    logEvent("info", "memory", "memory_scan_warning", { metadata: toLogPayload(scan, "agent", "memory_summaries", conversationId) });
  }

  await query(
    `INSERT INTO memory_summaries (conversation_id, summary, messages_summarized, message_range_start, message_range_end, privacy_tier)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [conversationId, response.content, messages.length, start, end, privacyTier]
  );

  return response.content;
}

// P6-1: read-time scan on conversation messages + summary text. Block-tier
// in enforce mode excludes the message from the hydrated context; log_only
// mode passes through with a structured log row. Messages and summary are
// scanned separately so a single bad message doesn't drop the whole history.
async function scanMessages(
  msgs: Array<{ role: string; content: string }>,
  conversationId: string,
): Promise<Array<{ role: string; content: string }>> {
  const safe: Array<{ role: string; content: string }> = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const r = await scanRetrievedMemory(m.content, {
      source: "conversation_summary",
      itemId: `${conversationId}#${i}`,
      conversationId,
    });
    if (r.ok) safe.push(m);
  }
  return safe;
}

export async function getConversationWithSummary(
  conversationId: string,
  recentLimit = 30,
  opts?: { privacy?: "required" | "preferred" }
): Promise<Array<{ role: string; content: string }>> {
  const privacyFilter = opts?.privacy === "required" ? "" : "AND privacy_tier <> 'local'";
  const countResult = await query<{ count: string }>(
    "SELECT COUNT(*) as count FROM messages WHERE conversation_id = $1",
    [conversationId]
  );
  const total = parseInt(countResult.rows[0].count, 10);

  if (total <= SUMMARY_THRESHOLD) {
    const all = await query<{ role: string; content: string }>(
      `SELECT role, content FROM messages WHERE conversation_id = $1 ${privacyFilter} ORDER BY created_at ASC`,
      [conversationId]
    );
    return scanMessages(all.rows, conversationId);
  }

  // Check for existing summary (cloud sessions skip local-tagged summaries)
  const summaryResult = await query<{ summary: string }>(
    `SELECT summary FROM memory_summaries WHERE conversation_id = $1 ${privacyFilter} ORDER BY created_at DESC LIMIT 1`,
    [conversationId]
  );

  // Get recent messages (cloud sessions skip local-tagged messages)
  const recent = await query<{ role: string; content: string }>(
    `SELECT role, content FROM messages WHERE conversation_id = $1 ${privacyFilter} ORDER BY created_at DESC LIMIT $2`,
    [conversationId, recentLimit]
  );
  const recentMessages = recent.rows.reverse();

  if (summaryResult.rows.length > 0) {
    const combined: Array<{ role: string; content: string }> = [
      { role: "system", content: `[Summary of earlier conversation: ${summaryResult.rows[0].summary}]` },
      ...recentMessages,
    ];
    return scanMessages(combined, conversationId);
  }

  // No summary yet - enqueue one async
  const olderMessages = await query<{ role: string; content: string; created_at: Date }>(
    `SELECT role, content, created_at FROM messages WHERE conversation_id = $1
     ${privacyFilter} ORDER BY created_at ASC LIMIT $2`,
    [conversationId, total - recentLimit]
  );

  if (olderMessages.rows.length > 5) {
    // Crossing the compression boundary is one of the six allowed
    // invalidation triggers - drop the cached system prompt so the next
    // turn rebuilds with the fresh summary in scope.
    invalidateSessionPrompt(conversationId, "compression");
    taskQueue.add("summarize-conversation", {
      conversationId,
      messages: olderMessages.rows,
      privacy: opts?.privacy,
    }).catch(() => {});
  }

  return scanMessages(recentMessages, conversationId);
}
