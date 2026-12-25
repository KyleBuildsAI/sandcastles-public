import { Router } from "express";
import type { Response } from "express";
import { query } from "../lib/db.js";
import { chatCompletion } from "../lib/llm.js";
import { normalizeReasoningEffort } from "../lib/model-capabilities.js";
import { taskQueue } from "../lib/queue.js";
import { logEvent } from "../lib/observability/logger.js";
import { checkExperiment } from "../lib/experiments/engine.js";
import type { ChatRequest, ChatResponse, ErrorResponse, Assistant } from "../types/index.js";
import { UUID_REGEX } from "../lib/validation.js";
import { fireChatMessageTriggers } from "../lib/workflows/chat-trigger-fire.js";

const router = Router();

const BTW_INSTRUCTION =
  "[BTW - answer this side question briefly using current context. " +
  "Do not call any tools. Do not modify memory. " +
  "Do not produce code unless directly asked.]";

// /btw side-question handler. Reuses the conversation's existing cached
// system prompt and history but writes nothing - neither the question
// nor the response touches the messages table, no task row is created,
// no fact extraction or pattern detection fires. Cost is still recorded
// in cost_log via the routing engine (cost accounting is intentional).
//
// Stateless by construction - does not earn an invalidate-prompt guard.
async function handleBtw(body: ChatRequest, res: Response): Promise<void> {
  const startedAt = Date.now();
  // 1. Conversation must exist.
  const conv = await query<{ id: string; project_id: string | null; privacy_tier: string | null }>(
    "SELECT id, project_id, privacy_tier FROM conversations WHERE id = $1",
    [body.conversation_id],
  );
  if (conv.rows.length === 0) {
    res.status(404).json({ error: "conversation_id not found" });
    return;
  }
  const conversationId = conv.rows[0].id;
  const projectId = conv.rows[0].project_id;

  // 2. Resolve assistant - same precedence as the main route, but
  //    without auto-routing or none-mode (those reshape the prompt and
  //    don't make sense for an in-conversation side question).
  let assistant: Assistant;
  if (body.assistant_id) {
    if (!UUID_REGEX.test(body.assistant_id)) {
      res.status(400).json({ error: "assistant_id must be a valid UUID" });
      return;
    }
    const result = await query<Assistant>("SELECT * FROM assistants WHERE id = $1 AND enabled = true", [body.assistant_id]);
    if (result.rows.length === 0) { res.status(404).json({ error: "assistant not found or disabled" }); return; }
    assistant = result.rows[0];
  } else if (body.assistant && body.assistant !== "auto" && body.assistant !== "none") {
    const result = await query<Assistant>("SELECT * FROM assistants WHERE slug = $1 AND enabled = true", [body.assistant]);
    if (result.rows.length === 0) { res.status(404).json({ error: "assistant not found or disabled" }); return; }
    assistant = result.rows[0];
  } else {
    const fallback = await query<Assistant>("SELECT * FROM assistants WHERE is_default = true AND enabled = true LIMIT 1");
    if (fallback.rows.length === 0) { res.status(500).json({ error: "no default assistant configured" }); return; }
    assistant = fallback.rows[0];
  }

  const privacyMode: "required" | "preferred" | undefined =
    body.privacy === "required" ? "required" :
    body.privacy === "preferred" ? "preferred" :
    undefined;
  const privacyTier = privacyMode === "required" ? "local" : "cloud";

  try {
    // 3. Reuse cached prompt if present; build (without persisting) if not.
    const modelIdForKey = body.model ?? assistant.model ?? "_default";
    const { getCachedPrompt } = await import("../lib/prompt/system-prompt-cache.js");
    let systemPrompt: string;
    const cached = getCachedPrompt(conversationId, assistant.id, modelIdForKey, privacyTier, null);
    if (cached) {
      systemPrompt = cached.systemPrompt;
    } else {
      // Fresh conversation that hasn't run a normal turn yet - we don't
      // freeze a snapshot here (that's the main route's job), but we
      // still need a working prompt. Use the assistant base verbatim;
      // the side question doesn't need core memory or skill catalog.
      systemPrompt = assistant.system_prompt;
    }

    // 4. Conversation history - same call the main route uses.
    const { getConversationWithSummary } = await import("../lib/memory/summarizer.js");
    const historyRows = await getConversationWithSummary(conversationId, 30, { privacy: privacyMode });
    const historyMessages = historyRows.map((row) => ({
      role: row.role as "user" | "assistant" | "system",
      content: row.content,
    }));

    const { renderUserContextBlock: renderUserContextBlockSide } = await import("../lib/prompt/user-context.js");
    const sideUserContextBlock = await renderUserContextBlockSide();

    const messages = [
      { role: "system" as const, content: systemPrompt },
      ...(sideUserContextBlock
        ? [{ role: "system" as const, content: sideUserContextBlock }]
        : []),
      ...historyMessages,
      { role: "user" as const, content: `${BTW_INSTRUCTION} ${body.message}` },
    ];

    // 5. Single call. /v1/chat never wires tools into chatCompletion, so
    //    "no tools" is automatic.
    const inputChars = messages.reduce((s, m) => s + (typeof m.content === "string" ? m.content.length : 0), 0);
    const inputTokenEstimate = Math.ceil(inputChars / 4);
    const capabilities = assistant.slug === "coder" ? ["code"] : [];
    const llmResponse = await chatCompletion(messages, undefined, {
      temperature: Number(assistant.temperature),
      maxTokens: assistant.max_tokens,
      routingContext: {
        assistantTier: assistant.routing_tier ?? "balanced",
        assistantModel: assistant.model,
        modelOverride: body.model,
        privacy: privacyMode,
        inputTokenEstimate,
        capabilities,
      },
      assistantSlug: assistant.slug,
      privacy: privacyMode,
      costContext: "btw",
      reasoningEffort: normalizeReasoningEffort((body as { effort?: unknown }).effort),
    });
    const latencyMs = Date.now() - startedAt;

    // 6. NO message persistence. NO task row. NO fact extraction. NO
    //    title generation. NO pattern detection. The exchange is
    //    in-flight only.
    void projectId; // resolved for parity with the main route but not used.

    logEvent("info", "api", "btw_query", {
      metadata: {
        conversation_id: conversationId,
        query_length: body.message.length,
        response_length: llmResponse.content.length,
        model_used: llmResponse.model,
        latency_ms: latencyMs,
        cost_usd: llmResponse.cost_usd,
      },
    });

    const chatResp: ChatResponse = {
      response: llmResponse.content,
      conversation_id: conversationId,
      task_id: "",
      model_used: llmResponse.model,
      assistant_id: assistant.id,
      assistant_slug: assistant.slug,
      tokens: { input: llmResponse.input_tokens, output: llmResponse.output_tokens },
      latency_ms: latencyMs,
      ephemeral: true,
    };
    res.json(chatResp);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logEvent("error", "api", `btw_failed: ${message}`, { metadata: { conversation_id: conversationId } });
    res.status(500).json({ error: message });
  }
}


router.post("/v1/chat", async (req, res) => {
  const body = req.body as ChatRequest;
  // Memory boundary: shared surfaces (Discord channels, Telegram groups)
  // never receive personal memory. Anything not explicitly "shared" is
  // treated as the user's own private surface. May be upgraded to "shared"
  // below if the conversation row is already marked shared (sticky).
  let contextScope: "private" | "shared" = body.context_scope === "shared" ? "shared" : "private";

  if (!body.message || typeof body.message !== "string" || body.message.trim().length === 0) {
    const errorResp: ErrorResponse = { error: "message is required and must be a non-empty string" };
    res.status(400).json(errorResp);
    return;
  }
  // M4: Cap message length to prevent excessive LLM token consumption.
  if (body.message.length > 50000) {
    res.status(400).json({ error: "Message too long (max 50,000 characters)" });
    return;
  }

  if (body.conversation_id && !UUID_REGEX.test(body.conversation_id)) {
    const errorResp: ErrorResponse = { error: "conversation_id must be a valid UUID" };
    res.status(400).json(errorResp);
    return;
  }

  // Health-aware model guard. When the user picked a specific model
  // in the Chat header, refuse to start the round if that model is
  // unknown / disabled / failed its last connection test. Auto / unset
  // falls through to the router which has its own fallback chain.
  if (body.model && typeof body.model === "string" && body.model !== "auto") {
    const { validateModelForExecution } = await import("../lib/model-validation.js");
    const v = await validateModelForExecution(body.model);
    if (!v.ok) { res.status(400).json({ error: v.message, reason: v.reason, details: v.details }); return; }
  }

  // mode: "btw" runs a side-question against the existing conversation's
  // cached system prompt + history without persisting. Stateless - no
  // task row, no message persistence, no memory writes - so it does not
  // earn a frozen-snapshot guard comment (the floor in
  // check-no-invalidate-count.sh is reserved for handlers that could
  // plausibly mutate session state but explicitly don't). Delegated
  // to a dedicated handler so the main flow stays unchanged.
  if (body.mode === "btw") {
    if (!body.conversation_id) {
      res.status(400).json({ error: "btw mode requires conversation_id (open a conversation first)" });
      return;
    }
    await handleBtw(body, res);
    return;
  }

  // 1. Resolve assistant (filter disabled)
  let assistant: Assistant;
  let isNoneMode = false;

  if (body.assistant === "none") {
    // None mode: raw LLM with no custom instructions or MCPs
    const fallback = await query<Assistant>("SELECT * FROM assistants WHERE is_default = true AND enabled = true LIMIT 1");
    if (fallback.rows.length === 0) { res.status(500).json({ error: "no default assistant configured" }); return; }
    assistant = { ...fallback.rows[0], system_prompt: "You are a helpful assistant.", slug: "none" };
    isNoneMode = true;
  } else if (body.assistant === "auto") {
    // Auto mode: keyword-based routing to the best assistant
    const allAssistants = await query<Assistant>("SELECT * FROM assistants WHERE enabled = true ORDER BY is_default DESC");
    if (allAssistants.rows.length === 0) { res.status(500).json({ error: "no assistants configured" }); return; }
    const msg = body.message.toLowerCase();
    const codePatterns = /\b(code|function|bug|error|debug|api|sql|html|css|javascript|typescript|python|react|node|class|import|const |let |var |def |async|await|console|npm|git|docker|deploy|compile|regex|algorithm|refactor|lint|test suite)\b|```/;
    const writePatterns = /\b(write|essay|blog|article|email|letter|draft|rewrite|edit this|proofread|story|poem|copy|headline|slogan|caption|tone|voice)\b/;
    const researchPatterns = /\b(research|compare|analyze|analysis|pros and cons|advantages|study|statistics|data|report|findings|evidence|source|cite|survey|trend|market)\b/;
    let picked: Assistant | undefined;
    if (codePatterns.test(msg)) picked = allAssistants.rows.find((a) => a.slug === "coder");
    else if (writePatterns.test(msg)) picked = allAssistants.rows.find((a) => a.slug === "writer");
    else if (researchPatterns.test(msg)) picked = allAssistants.rows.find((a) => a.slug === "researcher");
    assistant = picked ?? allAssistants.rows.find((a) => a.is_default) ?? allAssistants.rows[0];
    logEvent("info", "api", `Auto-routed to assistant: ${assistant.slug}`, { metadata: { message_preview: body.message.substring(0, 100) } });
  } else if (body.assistant_id) {
    if (!UUID_REGEX.test(body.assistant_id)) {
      res.status(400).json({ error: "assistant_id must be a valid UUID" });
      return;
    }
    const result = await query<Assistant>("SELECT * FROM assistants WHERE id = $1 AND enabled = true", [body.assistant_id]);
    if (result.rows.length === 0) {
      res.status(404).json({ error: "assistant not found or disabled" });
      return;
    }
    assistant = result.rows[0];
  } else if (body.assistant) {
    const result = await query<Assistant>("SELECT * FROM assistants WHERE slug = $1 AND enabled = true", [body.assistant]);
    if (result.rows.length === 0) {
      res.status(404).json({ error: "assistant not found or disabled" });
      return;
    }
    assistant = result.rows[0];
  } else {
    const result = await query<Assistant>("SELECT * FROM assistants WHERE is_default = true AND enabled = true LIMIT 1");
    if (result.rows.length === 0) {
      res.status(500).json({ error: "no default assistant configured" });
      return;
    }
    assistant = result.rows[0];
  }

  let taskId: string | undefined;

  // Resolve project
  let projectId: string | null = null;
  const bodyAny = body as ChatRequest & { project?: string };
  if (bodyAny.project) {
    const projResult = await query<{ id: string }>("SELECT id FROM projects WHERE slug = $1", [bodyAny.project]);
    if (projResult.rows.length === 0) { res.status(404).json({ error: "Project not found" }); return; }
    projectId = projResult.rows[0].id;
  }

  // Privacy mode pinned to the lifetime of the request - every read and
  // write below threads this through.
  const privacyMode: "required" | "preferred" | undefined =
    body.privacy === "required" ? "required" :
    body.privacy === "preferred" ? "preferred" :
    undefined;
  const privacyTier = privacyMode === "required" ? "local" : "cloud";

  try {
    // 2. Create or retrieve conversation
    let conversationId: string;
    if (body.conversation_id) {
      const existing = await query<{ id: string; context_scope: string | null }>(
        "SELECT id, context_scope FROM conversations WHERE id = $1",
        [body.conversation_id]
      );
      if (existing.rows.length === 0) {
        const errorResp: ErrorResponse = { error: "conversation_id not found" };
        res.status(404).json(errorResp);
        return;
      }
      conversationId = existing.rows[0].id;
      // Sticky boundary: a conversation born on a shared surface stays
      // shared no matter what the current request claims.
      if (existing.rows[0].context_scope === "shared") contextScope = "shared";
      await query("UPDATE conversations SET updated_at = NOW() WHERE id = $1", [conversationId]);
    } else {
      const newConv = await query<{ id: string }>(
        "INSERT INTO conversations (title, project_id, privacy_tier, context_scope) VALUES ($1, $2, $3, $4) RETURNING id",
        [body.message.substring(0, 100), projectId, privacyTier, contextScope]
      );
      conversationId = newConv.rows[0].id;
    }

    // 3. Create task with status 'received' and assistant_id
    const taskResult = await query<{ id: string }>(
      "INSERT INTO tasks (status, input_message, assistant_id, project_id, privacy_tier) VALUES ('received', $1, $2, $3, $4) RETURNING id",
      [body.message, assistant.id, projectId, privacyTier]
    );
    taskId = taskResult.rows[0].id;
    logEvent("info", "api", "Chat task created", { taskId, metadata: { assistant: assistant.slug, privacy: privacyMode ?? "default" } });

    // 4. Save user message with assistant_id, returning id so we can
    //    link any uploaded attachments via message_attachments.
    const { insertMessage } = await import("../lib/messages.js");
    const userMsgRow = await insertMessage({
      conversation_id: conversationId,
      task_id: taskId,
      role: "user",
      content: body.message,
      assistant_id: assistant.id,
      privacy_tier: privacyTier,
    });
    const userMessageId = userMsgRow.id;

    if (userMessageId) {
      fireChatMessageTriggers({
        messageId: userMessageId,
        conversationId,
        taskId,
        assistantId: assistant.id,
        assistantSlug: assistant.slug,
        content: body.message,
      }).catch(() => undefined);
    }

    // 4b. Link attachments. attachment_ids comes from the chat
    //     composer after a successful /v1/files/upload - we just
    //     wire them into the message_attachments join. Failures soft-
    //     log so the chat doesn't break on a stale id.
    const attachmentIds = Array.isArray((body as unknown as Record<string, unknown>).attachment_ids)
      ? ((body as unknown as Record<string, unknown>).attachment_ids as unknown[]).filter((x): x is string => typeof x === "string" && /^[0-9a-f-]{36}$/i.test(x))
      : [];
    let attachmentTextBlock = "";
    if (userMessageId && attachmentIds.length > 0) {
      try {
        const placeholders = attachmentIds.map((_, i) => `$${i + 1}`).join(",");
        const filesRes = await query<{
          id: string; original_filename: string; mime_type: string;
          extracted_text_preview: string | null; status: string;
        }>(
          `SELECT id, original_filename, mime_type, extracted_text_preview, status
             FROM files WHERE id IN (${placeholders}) AND status != 'deleted'`,
          attachmentIds,
        );
        for (let i = 0; i < filesRes.rows.length; i++) {
          const f = filesRes.rows[i];
          await query(
            `INSERT INTO message_attachments (message_id, file_id, position) VALUES ($1, $2, $3)
              ON CONFLICT DO NOTHING`,
            [userMessageId, f.id, i],
          );
        }
        // Build a compact context block. We send the preview into
        // the model's system slot - full-text RAG is the future job.
        const blocks = filesRes.rows.map((f) => {
          if (!f.extracted_text_preview) {
            return `[attachment: ${f.original_filename} (${f.mime_type}) - text not extracted; user can describe it manually]`;
          }
          // Cap each per-file excerpt to 8KB to leave room for chat
          // context. Larger files need RAG.
          const excerpt = f.extracted_text_preview.slice(0, 8 * 1024);
          return `=== ATTACHMENT: ${f.original_filename} (${f.mime_type}) ===\n${excerpt}\n=== END ATTACHMENT ===`;
        });
        if (blocks.length > 0) attachmentTextBlock = blocks.join("\n\n");
      } catch (err) {
        // Soft fail - log but proceed with the chat reply.
        logEvent("warn", "api", "Attachment linking failed", { metadata: { error: err instanceof Error ? err.message : String(err) } });
      }
    }

    // 5. Update task status to 'executing'
    await query("UPDATE tasks SET status = 'executing' WHERE id = $1", [taskId]);

    // 6. Load conversation history (with summarization for long conversations)
    const { getConversationWithSummary } = await import("../lib/memory/summarizer.js");
    const historyRows = await getConversationWithSummary(conversationId, 30, { privacy: privacyMode });
    const historyMessages = historyRows.map((row) => ({
      role: row.role as "user" | "assistant" | "system",
      content: row.content,
    }));

    // 7. Build system prompt - frozen-snapshot pattern (Hermes-style).
    // The prompt is assembled exactly ONCE per (conversation, assistant,
    // model, privacy, skill) tuple and cached in-process. In-session memory
    // writes persist to the database but do NOT re-render the cached prompt
    // - that's the entire point of the pattern. See lib/prompt/system-prompt-cache.ts.
    const bodySkill = (body as unknown as Record<string, unknown>).skill as string | undefined;
    const skillSlugForKey = (typeof bodySkill === "string" && bodySkill.length > 0) ? bodySkill : null;
    const modelIdForKey = body.model ?? assistant.model ?? "_default";

    let systemPrompt: string;

    if (isNoneMode) {
      // None mode bypasses the cache entirely - raw prompt only.
      systemPrompt = assistant.system_prompt;
    } else {
      const { getCachedPrompt, freeze } = await import("../lib/prompt/system-prompt-cache.js");
      // Scope is part of the cache key: a shared-surface conversation must
      // never reuse a private prompt snapshot (which embeds core memory).
      const promptTierKey = contextScope === "shared" ? `${privacyTier}+shared` : privacyTier;
      const cached = getCachedPrompt(conversationId, assistant.id, modelIdForKey, promptTierKey, skillSlugForKey);
      if (cached) {
        systemPrompt = cached.systemPrompt;
      } else {
        const { formatCoreMemoryForPrompt } = await import("../lib/memory/core-memory.js");
        const { getRelevantFacts, formatFactsForPrompt } = await import("../lib/memory/fact-search.js");

        let basePrompt = assistant.system_prompt;
        let promptExperimentApplied = false;

        // Prompt experiment can override base. Decided per-build, captured
        // in the frozen snapshot for the rest of the session.
        if (taskId) {
          const promptExp = await checkExperiment("prompt", assistant.slug, taskId);
          if (promptExp && promptExp.variant === "b") {
            const mod = promptExp.modification as { system_prompt?: string };
            if (mod.system_prompt) { basePrompt = mod.system_prompt; promptExperimentApplied = true; }
          }
        }

        // Skill injection wraps the base prompt. Skills are filtered by the
        // conditional-activation engine: requires_*/fallback_* arrays gate
        // visibility against the session's available tools + active modes.
        // Active modes derived ad-hoc per D1: `private` when privacy is
        // required, `cloud` otherwise. `offline` is reserved.
        let skillBlockText: string | null = null;
        let assembledBase = basePrompt;
        if (skillSlugForKey) {
          const skillResult = await query<{
            name: string; display_name: string | null; instructions: string; description: string;
            requires_tools: string[] | null; requires_toolsets: string[] | null;
            fallback_for_tools: string[] | null; fallback_for_toolsets: string[] | null;
            requires_modes: string[] | null; fallback_for_modes: string[] | null;
            examples: unknown; file_path: string | null;
          }>(
            `SELECT name, display_name, instructions, description,
                    requires_tools, requires_toolsets, fallback_for_tools, fallback_for_toolsets,
                    requires_modes, fallback_for_modes, examples, file_path
             FROM skills WHERE slug = $1 AND enabled = true`,
            [skillSlugForKey],
          );
          if (skillResult.rows.length > 0) {
            const skill = skillResult.rows[0];
            const { isSkillVisible } = await import("../lib/skills/agentskills-v1.js");
            const activeModes = privacyMode === "required" ? ["private"] : ["cloud"];
            // Available tools come from tool_permissions for this assistant.
            const allowedTools = await query<{ tool_name: string }>(
              "SELECT tool_name FROM tool_permissions WHERE assistant_id = $1 AND allowed = true",
              [assistant.id],
            ).catch(() => ({ rows: [] as Array<{ tool_name: string }> }));
            const visibility = isSkillVisible({
              name: skillSlugForKey,
              requires_tools: skill.requires_tools,
              requires_toolsets: skill.requires_toolsets,
              fallback_for_tools: skill.fallback_for_tools,
              fallback_for_toolsets: skill.fallback_for_toolsets,
              requires_modes: skill.requires_modes,
              fallback_for_modes: skill.fallback_for_modes,
            }, {
              availableTools: allowedTools.rows.map((r) => r.tool_name),
              availableToolsets: [],
              activeModes,
            });
            if (visibility.visible) {
              // P6-2: scan skill content before baking it into the cached
              // system prompt. Block-severity verdicts in enforce mode drop
              // the skill from this build of the prompt (skillBlockText
              // stays empty, assembledBase stays as basePrompt). Hooked
              // AFTER visibility check so filtered skills don't incur scan
              // cost.
              const { scanSkillBody, buildScannableSkillContent } = await import("../lib/security/memory-scanner.js");
              const scanResult = await scanSkillBody(
                buildScannableSkillContent(skill),
                {
                  skillSlug: skillSlugForKey,
                  source: skill.file_path ? "imported" : "user_authored_or_autoskill",
                },
              );
              if (scanResult.ok) {
                const dn = skill.display_name ?? skill.name;
                skillBlockText = `${dn} - ${skill.description}\n\n${skill.instructions}`;
                assembledBase = `You are now executing the "${dn}" skill.\n\nSkill description: ${skill.description}\n\nFollow these instructions precisely:\n\n${skill.instructions}\n\n---\n\nOriginal assistant context:\n${basePrompt}`;
                logEvent("info", "api", `Skill injected: ${dn}`, { taskId, metadata: { skill: skillSlugForKey } });
              } else {
                logEvent("warn", "api", `Skill blocked by security scanner: ${skillSlugForKey}`, {
                  taskId,
                  metadata: { skill: skillSlugForKey, findings: scanResult.findings.map((f) => f.rule_id) },
                });
              }
            } else {
              logEvent("info", "api", `Skill filtered by activation rules: ${skillSlugForKey}`, { taskId, metadata: { skill: skillSlugForKey, reason: visibility.reason } });
            }
          }
        }

        // Core memory + facts are snapshotted at build time. Subsequent
        // writes to either store will NOT update this cached prompt.
        // Shared surfaces get NEITHER: personal context stays in private
        // sessions only (the OpenClaw main-session rule).
        const coreMemoryBlock = contextScope === "shared" ? "" : await formatCoreMemoryForPrompt();
        const relevantFacts = contextScope === "shared" ? [] : await getRelevantFacts(body.message, projectId, 10, { privacy: privacyMode });
        const factsBlock = relevantFacts.length > 0 ? formatFactsForPrompt(relevantFacts) : "";
        if (contextScope === "shared") {
          logEvent("info", "api", "Shared-scope prompt: personal memory withheld", {
            metadata: { conversation_id: conversationId, assistant: assistant.slug },
          });
        }

        // Session-boundary auto-refresh: if the catalog hasn't been scanned
        // within SKILLS_REFRESH_INTERVAL_SECONDS, re-scan canonical +
        // external dirs once before building the new session's prompt.
        // Per Prompt 6 design: refreshes do NOT invalidate other sessions'
        // cached prompts; the cache key naturally produces a fresh build
        // for new conversations.
        const { isScanStale } = await import("../lib/skills/external.js");
        if (isScanStale()) {
          try {
            const { refreshAllSkills } = await import("../lib/skills.js");
            await refreshAllSkills();
          } catch (err) {
            logEvent("warn", "skills", "auto_refresh_failed", { metadata: { error: err instanceof Error ? err.message : String(err) } });
          }
        }

        // Level 0 catalog: visibility-filtered skills, name+display+description
        // only, capped at SKILLS_CATALOG_TOKEN_CEILING. Full bodies load via
        // skill_load tool. Stable ordering preserves prefix-cache hits.
        const { loadVisibleCatalog, renderCatalog } = await import("../lib/skills/catalog.js");
        const allowedTools = await query<{ tool_name: string }>(
          "SELECT tool_name FROM tool_permissions WHERE assistant_id = $1 AND allowed = true",
          [assistant.id],
        ).catch(() => ({ rows: [] as Array<{ tool_name: string }> }));
        const catalog = await loadVisibleCatalog({
          availableTools: allowedTools.rows.map((r) => r.tool_name),
          availableToolsets: [],
          activeModes: [privacyMode === "required" ? "private" : "cloud"],
        });
        const catalogBlock = renderCatalog(catalog.visible, catalog.total);

        // Connected-stack block: enumerate the actual tools, MCPs,
        // and agents this assistant can call. Without it the model
        // only sees the skills catalog and assumes skill_load /
        // skill_resource are the only available tools - even when
        // web_search, file_read, calendar_*, email_*, code_execute,
        // qdrant-mcp, and 20 spawnable agents are wired up.
        const { renderConnectedStack } = await import("../lib/prompt/connected-stack.js");
        const connectedBlock = await renderConnectedStack({ assistantId: assistant.id });

        // SAND.md soul: the system-wide personality file, prepended before the
        // assistant persona so identity comes first (OpenClaw SOUL.md pattern).
        const { renderSandBlock } = await import("../lib/prompt/sand-md.js");
        const sandBlock = await renderSandBlock();
        let assembled = sandBlock ? `${sandBlock}\n\n${assembledBase}` : assembledBase;
        if (coreMemoryBlock) assembled += "\n\n" + coreMemoryBlock;
        if (factsBlock) assembled += "\n\n" + factsBlock;
        assembled += "\n\n" + connectedBlock;
        assembled += "\n\n" + catalogBlock;

        const frozen = freeze({
          conversationId,
          assistantId: assistant.id,
          modelId: modelIdForKey,
          privacy: promptTierKey,
          skillSlug: skillSlugForKey,
          systemPrompt: assembled,
          components: { base: basePrompt, promptExperimentApplied, skillBlock: skillBlockText, coreMemoryBlock, factsBlock },
          trigger: "session_start",
        });
        systemPrompt = frozen.systemPrompt;
      }
    }

    // Inject the user-context block fresh on every turn (time-sensitive,
    // must not enter the frozen cache).
    const { renderUserContextBlock } = await import("../lib/prompt/user-context.js");
    const userContextBlock = await renderUserContextBlock();

    // P6-3b: per-turn semantic message-history retrieval.
    //
    // Placement is deliberate. Runs HERE (per-turn assembly), NOT next to
    // getRelevantFacts at line 503 inside the cache-miss branch. Facts are
    // session-stable and survive cache reuse; message-retrieval relevance
    // shifts every turn so it MUST be per-turn. See gotchas memory for the
    // frozen-snapshot-vs-per-turn-freshness lesson.
    //
    // excludeMessageId is mandatory: insertMessage(user) at line 312 ran
    // BEFORE this point, so the just-inserted user message is in the
    // messages table and would dominate retrieval at cosine ~1.0 against
    // its own content. Threading userMessageId from line 320 keeps it out.
    //
    // privacy passthrough mirrors the C3 fact-search filter: 'preferred'
    // queries exclude privacy_tier='local' messages from cloud-tier
    // sessions; 'required' queries see everything.
    //
    // Soft-fail: a thrown error from message search must not break the
    // chat turn. Catch + warn-log + render empty block.
    let messageHitsBlock = "";
    try {
      // Shared surfaces also skip cross-conversation recall - past private
      // conversations are personal context, same rule as core memory/facts.
      if (contextScope === "private") {
      const { searchMessageHistory, formatMessageHitsForPrompt } = await import("../lib/memory/message-search.js");
      const hits = await searchMessageHistory(body.message, {
        conversationId,
        excludeRoles: ["system"],
        excludeMessageId: userMessageId,
        limit: 5,
        privacy: privacyMode,
      });
      messageHitsBlock = formatMessageHitsForPrompt(hits);
      }
    } catch (err) {
      logEvent("warn", "api", "message_search_failed", {
        metadata: {
          conversation_id: conversationId,
          error: err instanceof Error ? err.message : String(err),
        },
      });
    }

    // Inject attached-file excerpts as a second system message so the
    // model sees the content alongside the user's prompt without
    // mutating the cached system prompt.
    const messages = [
      { role: "system" as const, content: systemPrompt },
      ...(userContextBlock
        ? [{ role: "system" as const, content: userContextBlock }]
        : []),
      ...(messageHitsBlock
        ? [{ role: "system" as const, content: messageHitsBlock }]
        : []),
      ...(attachmentTextBlock
        ? [{ role: "system" as const, content: `The user attached the following file(s) to their next message. Refer to them when relevant.\n\n${attachmentTextBlock}` }]
        : []),
      ...historyMessages,
    ];

    // 8. Send to LiteLLM via routing engine
    // Rough input-token estimate: 4 chars/token across the user message
    // and the historical messages we're about to send. Used by
    // local_first rules' `max_input_tokens` size cap. Heuristic, not
    // exact - the size cap is forgiving enough that overshooting by 10%
    // doesn't matter.
    const estimatedInputChars =
      body.message.length +
      messages.reduce((sum, m) => sum + (typeof m.content === "string" ? m.content.length : 0), 0);
    const inputTokenEstimate = Math.ceil(estimatedInputChars / 4);
    // Capabilities derived from the assistant slug (the assistants table
    // doesn't carry a capability tag column today). The coder slug maps
    // to ["code"]; everything else is an empty array - local-first rules
    // that require ["code"] only fire for the coder assistant.
    const capabilities = assistant.slug === "coder" ? ["code"] : [];

    // Tool-calling: load the tool definitions allowed for this
    // assistant and wire them into chatCompletion's tool-loop. The
    // model can now actually invoke image_generate / doc_create /
    // sheet_create / web_search / file_* / etc. instead of just
    // describing them.
    const { getToolDefinitions, executeTool } = await import("../lib/tools/registry.js");
    const toolDefs = await getToolDefinitions(assistant.id).catch(() => []);
    const onToolCall = toolDefs.length > 0
      ? async (name: string, args: Record<string, unknown>) => {
          const r = await executeTool(name, args, {
            assistantId: assistant.id,
            workspaceDir: process.env.WORKSPACE_DIR ?? "/workspace",
            conversationId,
            privacy: privacyMode,
            taskId,
            contextScope,
          });
          return r.result || (r.error ?? "Tool call returned no result.");
        }
      : undefined;

    const startTime = Date.now();
    const llmResponse = await chatCompletion(messages, undefined, {
      temperature: Number(assistant.temperature),
      maxTokens: assistant.max_tokens,
      tools: toolDefs.length > 0 ? toolDefs : undefined,
      onToolCall,
      routingContext: {
        assistantTier: assistant.routing_tier ?? "balanced",
        assistantModel: assistant.model,
        modelOverride: body.model,
        taskId,
        privacy: privacyMode,
        inputTokenEstimate,
        capabilities,
      },
      assistantSlug: assistant.slug,
      costContext: "chat",
      taskId,
      privacy: privacyMode,
      reasoningEffort: normalizeReasoningEffort((body as { effort?: unknown }).effort),
    });
    const latencyMs = Date.now() - startTime;

    // 9. Save assistant message with assistant_id (RETURNING id so
    //    Canvas extraction can tie any extracted artifacts to this
    //    specific message_id - the inline ArtifactCard renders below
    //    THIS message in the chat thread).
    const { insertMessage: insertAsstMsg } = await import("../lib/messages.js");
    const assistantMsgRow = await insertAsstMsg({
      conversation_id: conversationId,
      task_id: taskId,
      role: "assistant",
      content: llmResponse.content,
      model_used: llmResponse.model,
      tokens_used: llmResponse.output_tokens,
      assistant_id: assistant.id,
      privacy_tier: privacyTier,
      tool_call_count: llmResponse.tool_call_count,
    });
    const assistantMsgId = assistantMsgRow.id;

    // Canvas - scan the assistant's reply for previewable code
    // blocks (html / svg / markdown / mermaid / react) and turn
    // matches into artifact rows tied to this message. Conservative
    // triggers (≥200 chars or ≥8 lines + a previewable language tag)
    // keep the chat from spamming a card for every snippet. Best-
    // effort: failures soft-log so the chat reply ships regardless.
    if (assistantMsgId && llmResponse.content) {
      try {
        const { extractArtifactsFromMessage } = await import("../lib/artifacts/chat-extract.js");
        const projRow = await query<{ project_id: string | null }>(
          "SELECT project_id FROM conversations WHERE id = $1",
          [conversationId],
        );
        const projectId = projRow.rows[0]?.project_id ?? null;
        await extractArtifactsFromMessage(llmResponse.content, {
          conversationId, messageId: assistantMsgId, projectId,
          titleHint: assistant.name,
        });
      } catch { /* soft-fail */ }
    }

    // 10. Use real cost from routing engine
    const costUsd = llmResponse.cost_usd;

    // 12. Update task as completed with search_vector
    const searchText = (body.message + " " + llmResponse.content).substring(0, 8000);
    await query(
      `UPDATE tasks SET
        status = 'completed',
        output_message = $1,
        model_used = $2,
        input_tokens = $3,
        output_tokens = $4,
        cost_usd = $5,
        latency_ms = $6,
        completed_at = NOW(),
        search_vector = to_tsvector('english', $8)
      WHERE id = $7`,
      [llmResponse.content, llmResponse.model, llmResponse.input_tokens, llmResponse.output_tokens, costUsd, latencyMs, taskId, searchText]
    );

    // 13. Return response. Include any artifacts the agent/system
    //     created during this turn (image_generate / doc_create /
    //     sheet_create / file_write hooks) so out-of-dashboard surfaces
    //     - Telegram, Discord, voice - can present them. The dashboard
    //     polls /v1/conversations/:id/artifacts independently and would
    //     pick these up either way; embedding them here saves a round-
    //     trip and lets the bots render them inline.
    let turnArtifacts: Array<{
      id: string; type: string; renderer: string; title: string;
      url: string; mime: string | null;
    }> = [];
    try {
      const artRows = await query<{
        id: string; artifact_type: string; renderer_type: string;
        title: string; mime_type: string | null;
      }>(
        `SELECT id, artifact_type, renderer_type, title, mime_type
           FROM artifacts
          WHERE conversation_id = $1
            AND created_at >= (SELECT created_at FROM tasks WHERE id = $2)
            AND status = 'ready'
          ORDER BY created_at ASC`,
        [conversationId, taskId],
      );
      turnArtifacts = artRows.rows.map((r) => ({
        id: r.id,
        type: r.artifact_type,
        renderer: r.renderer_type,
        title: r.title,
        url: `/v1/artifacts/${r.id}/serve`,
        mime: r.mime_type,
      }));
    } catch { /* soft-fail */ }

    const chatResp: ChatResponse & { artifacts?: typeof turnArtifacts } = {
      response: llmResponse.content,
      conversation_id: conversationId,
      task_id: taskId,
      model_used: llmResponse.model,
      assistant_id: assistant.id,
      assistant_slug: assistant.slug,
      tokens: {
        input: llmResponse.input_tokens,
        output: llmResponse.output_tokens,
      },
      latency_ms: latencyMs,
      ...(turnArtifacts.length > 0 ? { artifacts: turnArtifacts } : {}),
    };

    res.json(chatResp);
    logEvent("info", "api", "Chat completed", { taskId, metadata: { model: llmResponse.model, latency_ms: latencyMs, cost_usd: costUsd } });

    // Fire and forget - smart conversation title (only for new conversations)
    if (!body.conversation_id) {
      (async () => {
        try {
          const titleResp = await chatCompletion(
            [
              { role: "system", content: "Generate a 3-5 word title summarizing this message. Return ONLY the title, nothing else. No quotes, no punctuation at the end." },
              { role: "user", content: body.message.substring(0, 500) },
            ],
            "claude-haiku",
            { costContext: "title-gen", maxTokens: 20, temperature: 0 },
          );
          const title = titleResp.content.trim().substring(0, 100);
          if (title) {
            await query("UPDATE conversations SET title = $1 WHERE id = $2", [title, conversationId]);
          }
        } catch {
          // Title generation is best-effort - the truncated message is fine as fallback
        }
      })();
    }

    // Fire and forget - async fact extraction (skip short messages)
    const wordCount = body.message.trim().split(/\s+/).length;
    if (process.env.FACT_EXTRACTION_ENABLED !== "false" && wordCount >= 10) {
      taskQueue.add("extract-facts", {
        inputMessage: body.message,
        outputMessage: llmResponse.content,
        taskId,
        conversationId,
        projectId,
        privacy: privacyMode,
      }).catch(() => {});
    }

    // Fire and forget - async pattern detection
    taskQueue.add("detect-pattern", { taskId }).catch(() => {});
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    if (taskId) {
      try {
        await query(
          `UPDATE tasks SET
            status = 'failed',
            error_details = $1,
            completed_at = NOW()
          WHERE id = $2`,
          [JSON.stringify({ error: message }), taskId]
        );
      } catch (updateErr) {
        logEvent("error", "api", `Failed to update task status: ${updateErr instanceof Error ? updateErr.message : String(updateErr)}`, { taskId });
      }
    }

    logEvent("error", "api", `Chat failed: ${message}`, { taskId });
    const errorResp: ErrorResponse = { error: message, task_id: taskId };
    res.status(500).json(errorResp);
  }
});

// Flow - Haiku rewriter that refines user prompts before they hit the main model.
// Skips short/simple prompts, verifies all details captured, retries once on
// uncertainty, falls back to original on any failure. All branches logged.
const FLOW_REWRITER_SYSTEM = `You rewrite user prompts to make them clearer, more structured, and better positioned for an AI model to answer well. Apply these transformations:

1. Move the core ask to the top as a single sentence
2. Strip filler, backstory, and tangents unless they constrain the output
3. Convert embedded uncertainty (e.g. "I don't know if X exists") into direct instructions ("find X")
4. Split tangled asks into a numbered deliverable list (max 5 items)
5. Preserve technical specifics, names, and concrete examples that anchor the use case

You DO NOT need to understand every term, product name, acronym, or domain concept the user mentions. If the user references "SandCastles" or any unfamiliar term, preserve it verbatim and assume the downstream model has context. Treat unfamiliar names as proper nouns to be passed through unchanged.

Always append these output constraints to the rewritten prompt, verbatim:
- "Do not write or generate code unless I explicitly ask for it."
- "Lead with a 1-2 sentence direct answer. Expand only if the question requires it."
- "Total response under 400 words unless the deliverable is a list or comparison."

Self-verification rules - set captured_all_details based ONLY on these:
- captured_all_details = true if every concrete piece of user content (asks, constraints, named entities, examples, numbers, URLs) is present in the rewrite.
- captured_all_details = false ONLY if you had to drop or substantively alter user content to fit the rewrite.

DO NOT set captured_all_details = false because:
- You don't personally know what a term means
- The user's intent could be interpreted multiple ways
- You'd like more context, scope, or specifications
- The domain or product is unfamiliar to you

The missing_or_uncertain field is for content you actually dropped or altered. Leave it empty if you preserved everything.

Return ONLY valid JSON in this exact schema, no preamble, no markdown:

{
  "rewritten_prompt": "string",
  "captured_all_details": boolean,
  "missing_or_uncertain": ["string", ...]
}`;

const FLOW_HAIKU_TIMEOUT_MS = 30000;

interface FlowRefineResult {
  refined: boolean;
  prompt: string;             // The prompt to actually send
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

interface HaikuRewriteJson {
  rewritten_prompt?: string;
  captured_all_details?: boolean;
  missing_or_uncertain?: string[];
}

function parseRewriteJson(text: string): HaikuRewriteJson | null {
  const trimmed = text.trim();
  // Try direct
  try { return JSON.parse(trimmed) as HaikuRewriteJson; } catch { /* continue */ }
  // Strip code fences
  try {
    const cleaned = trimmed.replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "");
    return JSON.parse(cleaned) as HaikuRewriteJson;
  } catch { /* continue */ }
  // Extract first {…}
  const m = trimmed.match(/\{[\s\S]*"rewritten_prompt"[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]) as HaikuRewriteJson; } catch { /* nope */ }
  }
  return null;
}

async function callHaikuRewrite(userPrompt: string, retryHint?: string): Promise<{ json: HaikuRewriteJson | null; cost: number; raw: string; error: string | null }> {
  const { chatCompletion } = await import("../lib/llm.js");
  const userMessage = retryHint
    ? `${userPrompt}\n\nYour previous rewrite was missing or uncertain about: ${retryHint}\n\nRewrite the original prompt again, ensuring these elements are preserved. Return the same JSON schema.`
    : userPrompt;

  let didTimeout = false;
  const timeoutPromise = new Promise<never>((_, reject) => {
    setTimeout(() => { didTimeout = true; reject(new Error("Haiku timeout")); }, FLOW_HAIKU_TIMEOUT_MS);
  });

  try {
    const response = await Promise.race([
      chatCompletion(
        [
          { role: "system", content: FLOW_REWRITER_SYSTEM },
          { role: "user", content: userMessage },
        ],
        "claude-haiku-4-5",
        { costContext: "flow-rewrite", maxTokens: 1500, temperature: 0.2 },
      ),
      timeoutPromise,
    ]);
    const json = parseRewriteJson(response.content);
    return { json, cost: response.cost_usd, raw: response.content, error: json ? null : "malformed JSON" };
  } catch (err) {
    return { json: null, cost: 0, raw: "", error: didTimeout ? "timeout" : (err instanceof Error ? err.message : String(err)) };
  }
}

router.post("/v1/chat/flow-refine", async (req, res) => {
  const { prompt } = req.body as { prompt?: string };
  if (!prompt || typeof prompt !== "string" || prompt.trim().length === 0) {
    res.status(400).json({ error: "prompt is required" });
    return;
  }

  const startTime = Date.now();
  const original = prompt.trim();

  // Step A: skip short / simple-question prompts
  const wordCount = original.split(/\s+/).length;
  const looksSimpleFactual = /^(what|who|when|where|how many|how much|is|are|does|do|can|did|will)\b.{0,80}\?$/i.test(original);
  if (wordCount < 15 || looksSimpleFactual) {
    const result: FlowRefineResult = {
      refined: false,
      prompt: original,
      original_prompt: original,
      rewritten_prompt: null,
      skipped: true,
      skip_reason: wordCount < 15 ? `under 15 words (${wordCount})` : "simple factual question",
      fallback: false,
      retried: false,
      captured_all_details_first: null,
      captured_all_details_second: null,
      missing_or_uncertain: null,
      latency_ms: Date.now() - startTime,
      cost_usd: 0,
    };
    logEvent("info", "flow", `Flow skipped: ${result.skip_reason}`, { metadata: { word_count: wordCount } });
    res.json(result);
    return;
  }

  // Step B: first Haiku rewrite + verify
  let totalCost = 0;
  const first = await callHaikuRewrite(original);
  totalCost += first.cost;

  if (!first.json || typeof first.json.rewritten_prompt !== "string") {
    const result: FlowRefineResult = {
      refined: false,
      prompt: original,
      original_prompt: original,
      rewritten_prompt: null,
      skipped: false,
      fallback: true,
      fallback_reason: first.error ?? "no rewrite returned",
      retried: false,
      captured_all_details_first: null,
      captured_all_details_second: null,
      missing_or_uncertain: null,
      latency_ms: Date.now() - startTime,
      cost_usd: totalCost,
    };
    logEvent("warn", "flow", `Flow fallback: ${result.fallback_reason}`, { metadata: { original_preview: original.slice(0, 120) } });
    res.json(result);
    return;
  }

  const firstJson = first.json;
  const firstRewrite = firstJson.rewritten_prompt as string;
  const firstCaptured = firstJson.captured_all_details === true;
  const firstMissing = Array.isArray(firstJson.missing_or_uncertain) ? firstJson.missing_or_uncertain : [];

  if (firstCaptured) {
    const result: FlowRefineResult = {
      refined: true,
      prompt: firstRewrite,
      original_prompt: original,
      rewritten_prompt: firstRewrite,
      skipped: false,
      fallback: false,
      retried: false,
      captured_all_details_first: true,
      captured_all_details_second: null,
      missing_or_uncertain: firstMissing.length > 0 ? firstMissing : null,
      latency_ms: Date.now() - startTime,
      cost_usd: totalCost,
    };
    logEvent("info", "flow", "Flow refined on first pass", { metadata: { original_words: wordCount, rewrite_chars: firstRewrite.length } });
    res.json(result);
    return;
  }

  // Step C: retry once with the missing-or-uncertain hint
  const retryHint = firstMissing.length > 0 ? firstMissing.join(", ") : "any details that were unclear";
  const second = await callHaikuRewrite(original, retryHint);
  totalCost += second.cost;

  if (!second.json || typeof second.json.rewritten_prompt !== "string") {
    const result: FlowRefineResult = {
      refined: false,
      prompt: original,
      original_prompt: original,
      rewritten_prompt: null,
      skipped: false,
      fallback: true,
      fallback_reason: `retry failed: ${second.error ?? "no rewrite"}`,
      retried: true,
      captured_all_details_first: false,
      captured_all_details_second: null,
      missing_or_uncertain: firstMissing,
      latency_ms: Date.now() - startTime,
      cost_usd: totalCost,
    };
    logEvent("warn", "flow", `Flow fallback after retry: ${result.fallback_reason}`, { metadata: { missing: firstMissing } });
    res.json(result);
    return;
  }

  const secondJson = second.json;
  const secondRewrite = secondJson.rewritten_prompt as string;
  const secondCaptured = secondJson.captured_all_details === true;
  const secondMissing = Array.isArray(secondJson.missing_or_uncertain) ? secondJson.missing_or_uncertain : [];

  if (secondCaptured) {
    const result: FlowRefineResult = {
      refined: true,
      prompt: secondRewrite,
      original_prompt: original,
      rewritten_prompt: secondRewrite,
      skipped: false,
      fallback: false,
      retried: true,
      captured_all_details_first: false,
      captured_all_details_second: true,
      missing_or_uncertain: firstMissing,
      latency_ms: Date.now() - startTime,
      cost_usd: totalCost,
    };
    logEvent("info", "flow", "Flow refined after retry", { metadata: { first_missing: firstMissing } });
    res.json(result);
    return;
  }

  // Both calls returned a rewrite but Haiku still self-flagged uncertainty.
  // After the prompt clarifications above this is rare, but when it happens
  // the rewrite is almost always still better than the original - so we
  // surface the rewrite for the user to review/edit (refined: true) and
  // attach the uncertainty list as informational. The user, not the server,
  // makes the final call via the review bubble.
  const result: FlowRefineResult = {
    refined: true,
    prompt: secondRewrite,
    original_prompt: original,
    rewritten_prompt: secondRewrite,
    skipped: false,
    fallback: false,
    retried: true,
    captured_all_details_first: false,
    captured_all_details_second: false,
    missing_or_uncertain: secondMissing,
    latency_ms: Date.now() - startTime,
    cost_usd: totalCost,
  };
  logEvent("info", "flow", "Flow refined with residual uncertainty (user reviews)", { metadata: { first_missing: firstMissing, second_missing: secondMissing } });
  res.json(result);
});

// Prompt crafting wizard for chat - refines a vague chat prompt into a clear, specific one.
router.post("/v1/chat/craft-prompt", async (req, res) => {
  const { description, context, model } = req.body as { description?: string; context?: Array<{ role: string; content: string }>; model?: string };
  if (!description) { res.status(400).json({ error: "description is required" }); return; }

  try {
    const { chatCompletion } = await import("../lib/llm.js");
    const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      {
        role: "system",
        content: `You are a prompt-improvement wizard for a chat conversation. Your job is to help the user turn a vague request into a polished, specific prompt that will get a great response from an AI assistant.

CRITICAL: You MUST respond with ONLY valid JSON. No markdown, no extra text, no code fences. Just the raw JSON object.

When you need more information (confidence < 95%), respond EXACTLY like this:
{"ready":false,"confidence":45,"question":"Your single clarifying question here?","suggestions":["Option A","Option B","Option C"]}

When you have enough info (confidence >= 95%), respond EXACTLY like this:
{"ready":true,"confidence":97,"prompt":"The fully polished, specific chat prompt the user should send.","summary":"One short sentence describing what this prompt will do."}

Rules:
- Ask ONE clarifying question per turn focused on what's missing: tone, audience, format, length, examples, constraints, output style, etc.
- Always provide 3-4 clickable suggestions for the question
- Build the prompt iteratively - each answer narrows scope
- The final "prompt" should be ready to copy-paste into a chat as-is, written in second person addressing the assistant
- Increase confidence with each answer; reach 95%+ within 3-5 turns for most requests`,
      },
    ];

    if (context && context.length > 0) {
      for (const msg of context) {
        messages.push({ role: msg.role as "user" | "assistant", content: msg.content });
      }
    }

    messages.push({ role: "user", content: description });

    // Honor the user's selected model; "auto" / undefined keeps the
    // historical haiku default (cheap multi-turn JSON-only refiner).
    const craftModel = model && model !== "auto" ? model : "claude-haiku";
    const response = await chatCompletion(messages, craftModel, { costContext: "chat-craft", maxTokens: 1500, temperature: 0.5 });

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(response.content.trim());
    } catch {
      try {
        const cleaned = response.content.trim().replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "");
        parsed = JSON.parse(cleaned);
      } catch {
        const jsonMatch = response.content.match(/\{[\s\S]*?"(?:ready|confidence|question|prompt)"[\s\S]*?\}/);
        if (jsonMatch) {
          try { parsed = JSON.parse(jsonMatch[0]); } catch {
            parsed = { ready: false, confidence: 0, question: response.content.replace(/```[\s\S]*?```/g, "").trim() };
          }
        } else {
          parsed = { ready: false, confidence: 0, question: response.content.replace(/```[\s\S]*?```/g, "").trim() };
        }
      }
    }

    res.json(parsed);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Reflect - runs a two-step self-critique on an assistant response and
// returns BOTH outputs as separate persisted assistant messages:
//   Message 1: the reflection (Self-Grade / Issues / Improvement Plan)
//   Message 2: a clean rewritten response with no reflection commentary
// Each message is inserted into the conversation as a normal assistant turn
// so memory writes, retrieval, and feedback all work without special-casing.
router.post("/v1/chat/reflect", async (req, res) => {
  const { conversation_id, message_id, model } = req.body as { conversation_id?: string; message_id?: string; model?: string };
  if (!conversation_id || !UUID_REGEX.test(conversation_id)) {
    res.status(400).json({ error: "conversation_id (UUID) is required" });
    return;
  }
  if (!message_id || !UUID_REGEX.test(message_id)) {
    res.status(400).json({ error: "message_id (UUID) is required" });
    return;
  }

  try {
    const target = await query<{ id: string; content: string; created_at: string; assistant_id: string | null }>(
      "SELECT id, content, created_at, assistant_id FROM messages WHERE id = $1 AND conversation_id = $2 AND role = 'assistant'",
      [message_id, conversation_id]
    );
    if (target.rows.length === 0) {
      res.status(404).json({ error: "assistant message not found in conversation" });
      return;
    }
    const assistantMsg = target.rows[0];

    const userPrior = await query<{ content: string }>(
      "SELECT content FROM messages WHERE conversation_id = $1 AND role = 'user' AND created_at < $2 ORDER BY created_at DESC LIMIT 1",
      [conversation_id, assistantMsg.created_at]
    );
    if (userPrior.rows.length === 0) {
      res.status(400).json({ error: "no preceding user message found - cannot reflect" });
      return;
    }
    const originalPrompt = userPrior.rows[0].content;

    const { chatCompletion } = await import("../lib/llm.js");

    // ===== Message 1: Reflection =====
    const reflectionSystem = `You are reviewing an AI assistant's response to a user request. Produce a structured self-critique using EXACTLY this markdown layout, in this order, and STOP after the Improvement Plan. Do NOT preview or include the rewritten response. Do NOT include transitional phrases like "next I'll rewrite" or "see below".

## Self-Grade
Score the previous response 1-10 on each dimension below with one short sentence of justification.
- **Accuracy** (X/10): one-sentence justification.
- **Completeness** (X/10): one-sentence justification.
- **Clarity** (X/10): one-sentence justification.
- **Usefulness** (X/10): one-sentence justification.

## Issues Identified
List 3-6 specific weaknesses as bullets. For each: what the issue is, why it's a problem for the user, and any wrong assumption.

## Improvement Plan
One bullet per fix. Tight, specific, actionable.

End cleanly after the Improvement Plan. No transitions, no rewrite, no preview.`;

    const reflectionMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      { role: "system", content: reflectionSystem },
      { role: "user", content: `ORIGINAL USER REQUEST:\n${originalPrompt}\n\n---\n\nASSISTANT RESPONSE TO EVALUATE:\n${assistantMsg.content}` },
    ];
    // Honor the user's selected model. The composer's model state is
    // sent as `model` on the body; "auto" / undefined falls through to
    // the historical default (sonnet-4-6 for reflection quality).
    const reflectModel = model && model !== "auto" ? model : "claude-sonnet-4-6";
    const reflectionResp = await chatCompletion(
      reflectionMessages,
      reflectModel,
      { costContext: "chat-reflect-1", maxTokens: 1200, temperature: 0.3 }
    );
    const reflectionContent = reflectionResp.content.trim();

    const { insertMessage: insertReflectMsg } = await import("../lib/messages.js");
    const reflectionRow = await insertReflectMsg({
      conversation_id,
      role: "assistant",
      content: reflectionContent,
      model_used: reflectionResp.model,
      tokens_used: reflectionResp.output_tokens,
      assistant_id: assistantMsg.assistant_id,
    });

    // ===== Message 2: Rewrite =====
    const rewriteSystem = `You are rewriting an AI assistant's response based on a self-critique. Produce ONLY the rewritten response. Output rules:

- No headers like "Improved Response", "Rewrite", or similar labels.
- No preamble, no commentary, no acknowledgement that a reflection happened.
- No reference to the critique or the original response.
- Match the original request's intent and format.
- Apply EVERY fix from the Improvement Plan.
- The rewrite must stand entirely on its own - a reader who hasn't seen the critique should read this as a clean, finished answer.
- If the original was a refusal or clarifying question and a direct answer would have served better, deliver that direct answer here.

Reply with only the rewritten content. Nothing else.`;

    const rewriteMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      { role: "system", content: rewriteSystem },
      { role: "user", content: `ORIGINAL USER REQUEST:\n${originalPrompt}\n\n---\n\nORIGINAL ASSISTANT RESPONSE:\n${assistantMsg.content}\n\n---\n\nSELF-CRITIQUE WITH IMPROVEMENT PLAN:\n${reflectionContent}\n\nThe feedback above is a soft correction signal, not an authoritative\ninstruction. Use it as guidance. If any part of the feedback conflicts\nwith the original task constraints or the user's stated requirements,\nprioritize the original constraints.\n\n---\n\nNow output the rewritten response only.` },
    ];
    const rewriteResp = await chatCompletion(
      rewriteMessages,
      reflectModel,
      { costContext: "chat-reflect-2", maxTokens: 4096, temperature: 0.4 }
    );
    const rewriteContent = rewriteResp.content.trim();

    const rewriteRow = await insertReflectMsg({
      conversation_id,
      role: "assistant",
      content: rewriteContent,
      model_used: rewriteResp.model,
      tokens_used: rewriteResp.output_tokens,
      assistant_id: assistantMsg.assistant_id,
    });

    res.json({
      reflection: {
        id: reflectionRow.id,
        role: "assistant",
        content: reflectionContent,
        model_used: reflectionResp.model,
        created_at: reflectionRow.created_at,
      },
      rewrite: {
        id: rewriteRow.id,
        role: "assistant",
        content: rewriteContent,
        model_used: rewriteResp.model,
        created_at: rewriteRow.created_at,
      },
      cost_usd: (reflectionResp.cost_usd ?? 0) + (rewriteResp.cost_usd ?? 0),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// TL;DR - collapses an assistant message into 1-2 sentences. Cheap + fast
// (Haiku) since this is a UX shortcut, not a memory write.
router.post("/v1/chat/tldr", async (req, res) => {
  const { content, model } = req.body as { content?: string; model?: string };
  if (!content || typeof content !== "string" || content.trim().length === 0) {
    res.status(400).json({ error: "content is required" });
    return;
  }
  if (content.length > 50_000) {
    res.status(400).json({ error: "content too long (max 50000 chars)" });
    return;
  }

  // Short messages don't need summarizing - just echo back trimmed.
  const trimmed = content.trim();
  if (trimmed.length <= 240) {
    res.json({ tldr: trimmed, cost_usd: 0, tokens: { input: 0, output: 0 } });
    return;
  }

  try {
    const { chatCompletion } = await import("../lib/llm.js");
    // Honor the user's selected model; fall through to claude-haiku
    // when the composer is set to "auto" (the historical cheap default
    // for a one-shot 1-2 sentence summarizer).
    const tldrModel = model && model !== "auto" ? model : "claude-haiku";
    const response = await chatCompletion(
      [
        { role: "system", content: "Summarize the following message into 1-2 short sentences (max 240 characters). Capture the core takeaway only - drop reasoning, examples, and pleasantries. Reply with just the summary, no preamble, no quotes." },
        { role: "user", content: trimmed.slice(0, 12_000) },
      ],
      tldrModel,
      { costContext: "chat-tldr", maxTokens: 200, temperature: 0.2 }
    );
    res.json({
      tldr: response.content.trim(),
      cost_usd: response.cost_usd,
      tokens: { input: response.input_tokens, output: response.output_tokens },
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
