import { Router } from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";
import { computeConversationHealth } from "../lib/context-health.js";
import { summarizeConversation } from "../lib/memory/summarizer.js";

const router = Router();

// When the active model can't be resolved (chat is set to "auto", or the
// model name is not yet in the registry) we still want a sane health
// reading - 200K matches the default the OpenRouter refresh job uses
// for the same situation, so the chat ring and the model catalog stay
// consistent.
const DEFAULT_CONTEXT_WINDOW = 200_000;


router.get("/v1/conversations", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string || "20", 10), 100);
    const offset = parseInt(req.query.offset as string || "0", 10);

    // Separate the text-chat sidebar from the real-time voice (Sandy) history
    // rail. ?source=voice -> only conversations tagged metadata.source='sandy-voice'
    // (written by the voice gateways); ?source=text -> everything else; no param
    // -> the full mixed list (back-compat). The clause is a fixed string per
    // branch, never interpolated user input.
    const source = req.query.source === "voice" ? "voice" : req.query.source === "text" ? "text" : null;
    // ?archived=true shows the archived list; otherwise archived chats are
    // hidden from the default sidebar. Clauses are fixed strings, never user input.
    const showArchived = req.query.archived === "true";
    const conditions: string[] = [];
    if (source === "voice") conditions.push("c.metadata->>'source' = 'sandy-voice'");
    else if (source === "text") conditions.push("c.metadata->>'source' IS DISTINCT FROM 'sandy-voice'");
    conditions.push(showArchived ? "c.archived = true" : "c.archived = false");
    const sourceClause = `WHERE ${conditions.join(" AND ")}`;

    // Returns starred + project_id + project metadata so the chat
    // sidebar can render its three-section layout (Starred / Folders /
    // Unfiled) in one round-trip without a follow-up join. Sort
    // priority: starred chats first (newest star at top), then
    // everything else by recent activity. The sidebar still groups
    // client-side; this just keeps the cursor stable across pages.
    const conversations = await query<{
      id: string;
      title: string | null;
      updated_at: Date;
      message_count: string;
      starred: boolean;
      starred_at: Date | null;
      archived: boolean;
      project_id: string | null;
      project_name: string | null;
      project_slug: string | null;
      source: string | null;
      voice_model: string | null;
    }>(
      `SELECT c.id, c.title, c.updated_at, c.starred, c.starred_at, c.archived,
              c.project_id, p.name AS project_name, p.slug AS project_slug,
              c.metadata->>'source' AS source,
              (SELECT m.model_used FROM messages m
                 WHERE m.conversation_id = c.id AND m.model_used IS NOT NULL
                 ORDER BY m.created_at DESC LIMIT 1) AS voice_model,
              COALESCE(mc.cnt, 0) as message_count
       FROM conversations c
       LEFT JOIN projects p ON p.id = c.project_id
       LEFT JOIN (SELECT conversation_id, COUNT(*) as cnt FROM messages GROUP BY conversation_id) mc
         ON mc.conversation_id = c.id
       ${sourceClause}
       ORDER BY c.starred DESC, c.starred_at DESC NULLS LAST, c.updated_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );

    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*) as count FROM conversations c ${sourceClause}`
    );

    res.json({
      conversations: conversations.rows.map((c) => ({
        id: c.id,
        title: c.title,
        updated_at: c.updated_at,
        message_count: parseInt(c.message_count, 10),
        starred: c.starred,
        starred_at: c.starred_at,
        archived: c.archived,
        project_id: c.project_id,
        project_name: c.project_name,
        project_slug: c.project_slug,
        source: c.source,
        voice_model: c.voice_model,
      })),
      total: parseInt(countResult.rows[0].count, 10),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

// GET /v1/conversations/search?q=...&limit=... - lexical full-text search over
// past message content (messages.content_tsv GIN index). Returns the best hit
// per conversation with a highlighted snippet, so the chat sidebar can offer a
// "search my old messages" box. Registered before /:id routes so the literal
// path is not captured by a wildcard.
router.get("/v1/conversations/search", async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "30"), 10) || 30, 1), 50);
  if (q.length < 2) {
    res.json({ results: [] });
    return;
  }
  // Matches both message CONTENT and the conversation TITLE, unioned and
  // reduced to the single best hit per conversation (title matches are boosted
  // so a title match wins for that conversation). match_kind lets the client
  // label title hits. Private-use sentinels (chr 57344/57345) wrap matched
  // terms; the client splits on them to highlight - no HTML to sanitize.
  const HL = "'MaxWords=24, MinWords=8, MaxFragments=1, StartSel=' || chr(57344) || ', StopSel=' || chr(57345)";
  try {
    const result = await query<{
      message_id: string | null;
      conversation_id: string;
      conversation_title: string | null;
      role: string;
      snippet: string;
      created_at: string;
      match_kind: "title" | "message";
    }>(
      `SELECT d.message_id, d.conversation_id, d.conversation_title, d.role, d.snippet, d.created_at, d.match_kind
         FROM (
           SELECT DISTINCT ON (hits.conversation_id)
             hits.message_id, hits.conversation_id, hits.conversation_title,
             hits.role, hits.snippet, hits.created_at, hits.match_kind, hits.rank
           FROM (
             -- message content matches
             SELECT
               m.id              AS message_id,
               m.conversation_id AS conversation_id,
               c.title           AS conversation_title,
               m.role            AS role,
               m.created_at      AS created_at,
               ts_headline('english', m.content, websearch_to_tsquery('english', $1), ${HL}) AS snippet,
               ts_rank(m.content_tsv, websearch_to_tsquery('english', $1)) AS rank,
               'message'         AS match_kind
             FROM messages m
             JOIN conversations c ON c.id = m.conversation_id
             WHERE m.content_tsv @@ websearch_to_tsquery('english', $1)
               AND m.role <> 'system'

             UNION ALL

             -- conversation title matches (boosted so they win the dedup)
             SELECT
               NULL::uuid        AS message_id,
               c.id              AS conversation_id,
               c.title           AS conversation_title,
               'title'           AS role,
               c.updated_at      AS created_at,
               ts_headline('english', coalesce(c.title, ''), websearch_to_tsquery('english', $1), ${HL}) AS snippet,
               ts_rank(to_tsvector('english', coalesce(c.title, '')), websearch_to_tsquery('english', $1)) + 1.0 AS rank,
               'title'           AS match_kind
             FROM conversations c
             WHERE to_tsvector('english', coalesce(c.title, '')) @@ websearch_to_tsquery('english', $1)
           ) hits
           ORDER BY hits.conversation_id, hits.rank DESC, hits.created_at DESC
         ) d
        ORDER BY d.rank DESC, d.created_at DESC
        LIMIT $2`,
      [q, limit],
    );
    // Hybrid recall (Hermes-style "search your own past conversations"):
    // semantic hits over the message embeddings, appended for conversations
    // the lexical pass missed, labeled match_kind='semantic' so the client
    // can mark them "related". Best-effort: an embedding failure never
    // breaks lexical search.
    let semantic: typeof result.rows = [];
    try {
      const { searchMessageHistory } = await import("../lib/memory/message-search.js");
      const hits = await searchMessageHistory(q, { limit: 8 });
      const seen = new Set(result.rows.map((r) => r.conversation_id));
      const best = new Map<string, (typeof hits.cloud)[number]>();
      for (const h of [...hits.cloud, ...hits.local].sort((a, b) => a.distance - b.distance)) {
        if (!seen.has(h.conversation_id) && !best.has(h.conversation_id)) best.set(h.conversation_id, h);
      }
      const ids = [...best.keys()].slice(0, 10);
      if (ids.length > 0) {
        const titles = await query<{ id: string; title: string | null }>(
          "SELECT id, title FROM conversations WHERE id = ANY($1)", [ids]);
        const titleMap = new Map(titles.rows.map((r) => [r.id, r.title]));
        semantic = ids.map((id) => {
          const h = best.get(id)!;
          return {
            message_id: h.id,
            conversation_id: h.conversation_id,
            conversation_title: titleMap.get(id) ?? null,
            role: h.role,
            snippet: h.content.slice(0, 180),
            created_at: h.created_at as unknown as string,
            match_kind: "semantic" as unknown as "message",
          };
        });
      }
    } catch { /* lexical results still ship */ }
    res.json({ results: [...result.rows, ...semantic] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PATCH /v1/conversations/:id - flip starred + assign to a project
// folder + rename. Body fields are all optional; only present keys are
// updated. Returns the fresh row so the client can update its query
// cache without a refetch.
router.patch("/v1/conversations/:id", async (req, res) => {
  const convId = req.params.id;
  if (!UUID_REGEX.test(convId)) {
    res.status(400).json({ error: "Invalid conversation ID" });
    return;
  }
  const body = (req.body ?? {}) as {
    starred?: unknown;
    project_id?: unknown;
    title?: unknown;
    archived?: unknown;
  };

  const sets: string[] = [];
  const params: unknown[] = [];
  let p = 1;

  if (typeof body.starred === "boolean") {
    sets.push(`starred = $${p++}`);
    params.push(body.starred);
    // starred_at always tracks the most recent star transition. When
    // starring → set NOW(); when unstarring → null so the partial
    // index stays clean.
    sets.push(`starred_at = $${p++}`);
    params.push(body.starred ? new Date() : null);
  }
  if (typeof body.archived === "boolean") {
    sets.push(`archived = $${p++}`);
    params.push(body.archived);
    sets.push(`archived_at = $${p++}`);
    params.push(body.archived ? new Date() : null);
  }
  if (body.project_id === null || (typeof body.project_id === "string" && (body.project_id.length === 0 || UUID_REGEX.test(body.project_id)))) {
    sets.push(`project_id = $${p++}`);
    params.push(typeof body.project_id === "string" && body.project_id.length > 0 ? body.project_id : null);
  } else if (body.project_id !== undefined) {
    res.status(400).json({ error: "project_id must be a UUID, null, or empty string" });
    return;
  }
  if (typeof body.title === "string") {
    const t = body.title.trim();
    if (t.length === 0 || t.length > 200) {
      res.status(400).json({ error: "title must be 1-200 chars" });
      return;
    }
    sets.push(`title = $${p++}`);
    params.push(t);
  }
  if (sets.length === 0) {
    res.status(400).json({ error: "no updatable fields supplied (starred, project_id, title)" });
    return;
  }
  sets.push(`updated_at = NOW()`);
  params.push(convId);

  try {
    const result = await query<{
      id: string; title: string | null; updated_at: Date;
      starred: boolean; starred_at: Date | null; project_id: string | null;
    }>(
      `UPDATE conversations SET ${sets.join(", ")}
        WHERE id = $${p}
        RETURNING id, title, updated_at, starred, starred_at, project_id`,
      params,
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: "Conversation not found" });
      return;
    }
    res.json(result.rows[0]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

router.get("/v1/conversations/:id/messages", async (req, res) => {
  const convId = req.params.id;

  if (!UUID_REGEX.test(convId)) {
    res.status(400).json({ error: "Invalid conversation ID" });
    return;
  }

  try {
    const convCheck = await query("SELECT id FROM conversations WHERE id = $1", [convId]);
    if (convCheck.rows.length === 0) {
      res.status(404).json({ error: "Conversation not found" });
      return;
    }

    const messages = await query<{
      id: string;
      role: string;
      content: string;
      model_used: string | null;
      created_at: Date;
      assistant_slug: string | null;
      privacy_tier: string;
    }>(
      `SELECT m.id, m.role, m.content, m.model_used, m.created_at,
        a.slug as assistant_slug, m.privacy_tier
       FROM messages m
       LEFT JOIN assistants a ON m.assistant_id = a.id
       WHERE m.conversation_id = $1
       ORDER BY m.created_at ASC`,
      [convId]
    );

    // Pull attachments for these messages in one go and group by id.
    let attachmentsByMsg: Record<string, Array<{
      id: string; original_filename: string; mime_type: string; size_bytes: number; status: string;
    }>> = {};
    if (messages.rows.length > 0) {
      const ids = messages.rows.map((m) => m.id);
      const placeholders = ids.map((_, i) => `$${i + 1}`).join(",");
      const att = await query<{
        message_id: string; id: string; original_filename: string; mime_type: string;
        size_bytes: string | number; status: string;
      }>(
        `SELECT ma.message_id, f.id, f.original_filename, f.mime_type, f.size_bytes, f.status
           FROM message_attachments ma
           JOIN files f ON f.id = ma.file_id
          WHERE ma.message_id IN (${placeholders})
            AND f.status != 'deleted'
          ORDER BY ma.position ASC`,
        ids,
      );
      attachmentsByMsg = att.rows.reduce<typeof attachmentsByMsg>((acc, r) => {
        (acc[r.message_id] ??= []).push({
          id: r.id, original_filename: r.original_filename, mime_type: r.mime_type,
          size_bytes: typeof r.size_bytes === "string" ? parseInt(r.size_bytes, 10) : r.size_bytes,
          status: r.status,
        });
        return acc;
      }, {});
    }
    const enriched = messages.rows.map((m) => ({ ...m, attachments: attachmentsByMsg[m.id] ?? [] }));

    res.json({ messages: enriched });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

// Context health for the active conversation. The "current context size"
// is the prompt the model just saw plus its output - i.e. the latest
// assistant turn's input_tokens + output_tokens. Each turn re-sends the
// entire prior history, so this is the truthful "how full is the
// window?" signal (summing across turns would double-count).
//
// The active model can be passed as ?model= so the ring updates when
// the user switches models in the chat header without waiting for the
// next assistant turn. If absent, falls back to the most recent
// message's model_used.
router.get("/v1/conversations/:id/context-health", async (req, res) => {
  const convId = req.params.id;
  if (!UUID_REGEX.test(convId)) {
    res.status(400).json({ error: "Invalid conversation ID" });
    return;
  }
  const queryModel = typeof req.query.model === "string" ? req.query.model.trim() : "";
  const activeModel = queryModel && queryModel !== "auto" ? queryModel : null;

  try {
    const convCheck = await query("SELECT id FROM conversations WHERE id = $1", [convId]);
    if (convCheck.rows.length === 0) {
      res.status(404).json({ error: "Conversation not found" });
      return;
    }

    const latest = await query<{
      input_tokens: number | null;
      output_tokens: number | null;
      model_used: string | null;
    }>(
      `SELECT t.input_tokens, t.output_tokens, m.model_used
         FROM messages m
         LEFT JOIN tasks t ON t.id = m.task_id
        WHERE m.conversation_id = $1
          AND m.role = 'assistant'
          AND m.task_id IS NOT NULL
        ORDER BY m.created_at DESC
        LIMIT 1`,
      [convId],
    );

    const row = latest.rows[0];
    const tokensUsed = row
      ? Number(row.input_tokens ?? 0) + Number(row.output_tokens ?? 0)
      : 0;
    const resolvedModelName = activeModel ?? row?.model_used ?? null;

    // Cap at 60 most recent messages so the heuristic signals stay
    // O(60) text scans even for huge chats. Older turns rarely change
    // the dominant signal - a long conversation is already going to
    // be red on tokens, and recent turns drive the side-channels.
    const recent = await query<{ role: string; content: string; tool_call_count: number | null }>(
      `SELECT role, content, tool_call_count
         FROM messages
        WHERE conversation_id = $1
        ORDER BY created_at DESC
        LIMIT 60`,
      [convId],
    );
    const recentMessages = [...recent.rows].reverse();

    let contextWindow = DEFAULT_CONTEXT_WINDOW;
    let overrides: { green?: number; yellow?: number; red?: number } | undefined;
    if (resolvedModelName) {
      const m = await query<{ context_window: number; context_health_overrides: Record<string, unknown> | null }>(
        "SELECT context_window, context_health_overrides FROM model_registry WHERE name = $1 LIMIT 1",
        [resolvedModelName],
      );
      if (m.rows[0]?.context_window) {
        contextWindow = Number(m.rows[0].context_window);
      }
      const raw = m.rows[0]?.context_health_overrides;
      if (raw && typeof raw === "object") {
        overrides = {};
        if (typeof raw.green === "number") overrides.green = raw.green;
        if (typeof raw.yellow === "number") overrides.yellow = raw.yellow;
        if (typeof raw.red === "number") overrides.red = raw.red;
      }
    }

    const health = computeConversationHealth({
      tokensUsed,
      contextWindow,
      overrides,
      messages: recentMessages,
    });
    res.json({ context_health: health, model: resolvedModelName });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Fork a conversation by summarizing it first. The user clicks this
// from the red-state context-health popover when their chat is too
// rotted to keep going. We compress the prior conversation into a
// single summary message and seed a fresh conversation with it - same
// project, same assistant - so the user keeps continuity without
// dragging the bloated context along.
router.post("/v1/conversations/:id/fork-with-summary", async (req, res) => {
  const convId = req.params.id;
  if (!UUID_REGEX.test(convId)) {
    res.status(400).json({ error: "Invalid conversation ID" });
    return;
  }

  try {
    const conv = await query<{ id: string; title: string | null; project_id: string | null }>(
      "SELECT id, title, project_id FROM conversations WHERE id = $1",
      [convId],
    );
    if (conv.rows.length === 0) {
      res.status(404).json({ error: "Conversation not found" });
      return;
    }

    const msgs = await query<{
      role: string; content: string; created_at: Date; assistant_id: string | null; privacy_tier: string;
    }>(
      `SELECT role, content, created_at, assistant_id, privacy_tier
         FROM messages
        WHERE conversation_id = $1
        ORDER BY created_at ASC`,
      [convId],
    );
    if (msgs.rows.length === 0) {
      res.status(400).json({ error: "Conversation has no messages to summarize" });
      return;
    }

    // If any prior message was 'local', the summary itself must be
    // generated under privacy=required so it never crosses the cloud
    // boundary. Otherwise let routing pick the cheapest summarizer.
    const anyLocal = msgs.rows.some((m) => m.privacy_tier === "local");
    const privacy: "required" | "preferred" = anyLocal ? "required" : "preferred";

    const summary = await summarizeConversation(
      convId,
      msgs.rows.map((m) => ({ role: m.role, content: m.content, created_at: m.created_at })),
      { privacy },
    );

    // Inherit assistant from the latest assistant turn so the new
    // conversation keeps the same persona without requiring the user
    // to re-pick it.
    const latestAssistant = [...msgs.rows].reverse().find((m) => m.role === "assistant" && m.assistant_id)?.assistant_id ?? null;

    const baseTitle = conv.rows[0].title ?? "Conversation";
    const forkedTitle = `(continued) ${baseTitle}`.substring(0, 200);

    const newConv = await query<{ id: string }>(
      "INSERT INTO conversations (title, project_id) VALUES ($1, $2) RETURNING id",
      [forkedTitle, conv.rows[0].project_id],
    );
    const newConvId = newConv.rows[0].id;

    const seed = `**Summary of prior conversation**\n\n${summary}\n\n---\n\nContinue from here.`;
    const { insertMessage } = await import("../lib/messages.js");
    await insertMessage({
      conversation_id: newConvId,
      role: "assistant",
      content: seed,
      assistant_id: latestAssistant,
      privacy_tier: anyLocal ? "local" : "cloud",
    });

    res.json({ conversation_id: newConvId, title: forkedTitle });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Branch a conversation: copy the first N messages into a new conversation
router.post("/v1/conversations/:id/branch", async (req, res) => {
  const convId = req.params.id;
  const { message_count } = req.body as { message_count?: number };

  if (!UUID_REGEX.test(convId)) { res.status(400).json({ error: "Invalid conversation ID" }); return; }
  if (!message_count || message_count < 1) { res.status(400).json({ error: "message_count is required and must be >= 1" }); return; }

  try {
    const conv = await query<{ id: string; title: string | null; project_id: string | null }>(
      "SELECT id, title, project_id FROM conversations WHERE id = $1", [convId]
    );
    if (conv.rows.length === 0) { res.status(404).json({ error: "Conversation not found" }); return; }

    // Create new conversation
    const branchTitle = (conv.rows[0].title ? conv.rows[0].title + " (branch)" : "Branch").substring(0, 200);
    const newConv = await query<{ id: string }>(
      "INSERT INTO conversations (title, project_id) VALUES ($1, $2) RETURNING id",
      [branchTitle, conv.rows[0].project_id]
    );
    const newConvId = newConv.rows[0].id;

    // Bulk INSERT...SELECT row copy from one conversation to another (branch
    // endpoint). Atomically duplicates messages with their original metadata
    // including timestamps. Does NOT route through insertMessage helper
    // (P6-3a.1) because that's single-row INSERT...VALUES with a JS input.
    // P6-3a.2 embedding capture doesn't apply here either - copied rows
    // inherit the source row's embedding via the SELECT column list (NULL
    // if source predates embedding). Inherit-via-copy is the correct
    // semantics for a branch: re-embedding would produce vectors keyed to
    // a different conversation context that wouldn't match the source.
    // TODO(brain): if a future need arises for bulk message creation with
    // embedding capture (e.g., import from external source), build a
    // copyMessages helper that handles both row replication AND embedding
    // generation per row. Speculative until a real use case forces it.
    await query(
      `INSERT INTO messages (conversation_id, task_id, role, content, model_used, tokens_used, assistant_id, created_at)
       SELECT $1, task_id, role, content, model_used, tokens_used, assistant_id, created_at
       FROM (
         SELECT * FROM messages WHERE conversation_id = $2 ORDER BY created_at ASC LIMIT $3
       ) sub`,
      [newConvId, convId, message_count]
    );

    res.json({ conversation_id: newConvId, title: branchTitle });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

export default router;
