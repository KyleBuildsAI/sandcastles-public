import { Router } from "express";
import { chatCompletion } from "../lib/llm.js";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();

interface CompareResult {
  model: string;
  response: string | null;
  error: string | null;
  cost_usd: number;
  tokens_in: number;
  tokens_out: number;
  latency_ms: number;
  fallback_used: boolean;
}

// POST /v1/compare - run the same prompt across up to 4 models in parallel.
// Each model call is independent; one failure does not affect the others.
//
// `histories` is an optional per-model map of prior turns. When provided,
// each model's request becomes [system?, ...histories[model], {role:user,
// content:prompt}], so each panel keeps its OWN conversational context
// across follow-up turns. The UI doesn't have to mash histories together
// or share state across panels - every model has its own thread that
// only sees what was actually said in its own panel.
router.post("/v1/compare", async (req, res) => {
  const { prompt, models, system, histories } = req.body as {
    prompt?: string;
    models?: string[];
    system?: string;
    histories?: Record<string, Array<{ role: "user" | "assistant"; content: string }>>;
  };

  if (!prompt || typeof prompt !== "string" || prompt.trim().length === 0) {
    res.status(400).json({ error: "prompt is required" }); return;
  }
  if (!Array.isArray(models) || models.length === 0) {
    res.status(400).json({ error: "models must be a non-empty array" }); return;
  }
  if (models.length > 4) {
    res.status(400).json({ error: "max 4 models" }); return;
  }
  if (prompt.length > 10000) {
    res.status(400).json({ error: "prompt too long (max 10,000 chars)" }); return;
  }

  const startedAt = Date.now();

  const settled = await Promise.allSettled(
    models.map(async (model): Promise<CompareResult> => {
      const t0 = Date.now();
      try {
        // Per-panel context: each model gets its own merged history.
        const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
        if (system && system.trim()) messages.push({ role: "system", content: system.trim() });
        const prior = histories?.[model] ?? [];
        for (const turn of prior) {
          if (turn && (turn.role === "user" || turn.role === "assistant") && typeof turn.content === "string") {
            messages.push({ role: turn.role, content: turn.content });
          }
        }
        messages.push({ role: "user", content: prompt.trim() });
        const r = await chatCompletion(messages, model, {
          costContext: "compare", maxTokens: 4096, temperature: 0.5,
        });
        return {
          model,
          response: r.content,
          error: null,
          cost_usd: r.cost_usd,
          tokens_in: r.input_tokens,
          tokens_out: r.output_tokens,
          latency_ms: Date.now() - t0,
          fallback_used: r.fallback_used,
        };
      } catch (err) {
        return {
          model,
          response: null,
          error: err instanceof Error ? err.message : String(err),
          cost_usd: 0,
          tokens_in: 0,
          tokens_out: 0,
          latency_ms: Date.now() - t0,
          fallback_used: false,
        };
      }
    })
  );

  const results: CompareResult[] = settled.map((s, i) => {
    if (s.status === "fulfilled") return s.value;
    return {
      model: models[i],
      response: null,
      error: s.reason instanceof Error ? s.reason.message : String(s.reason),
      cost_usd: 0, tokens_in: 0, tokens_out: 0,
      latency_ms: 0, fallback_used: false,
    };
  });

  logEvent("info", "compare", `Compare run: ${models.join(", ")}`, {
    metadata: {
      total_latency_ms: Date.now() - startedAt,
      success: results.filter((r) => !r.error).length,
      total: results.length,
    },
  });

  res.json({ results, total_latency_ms: Date.now() - startedAt });
});

// POST /v1/compare/branch-to-conversation - take a panel's full history
// from the comparison view and turn it into a real /chat conversation.
// Pure DB writes; no LLM call. The dashboard navigates the user to
// /chat?c=<id> after this returns.
//
// Body shape:
//   {
//     "title": "string",                    // optional - defaults from the model name
//     "model_used": "claude-sonnet",        // tagged onto every assistant row
//     "messages": [
//       { "role": "user",      "content": "..." },
//       { "role": "assistant", "content": "..." },
//       ...
//     ]
//   }
router.post("/v1/compare/branch-to-conversation", async (req, res) => {
  const { title, model_used, messages } = req.body as {
    title?: string;
    model_used?: string;
    messages?: Array<{ role: "user" | "assistant"; content: string }>;
  };
  if (!Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: "messages must be a non-empty array" });
    return;
  }
  if (messages.length > 100) {
    res.status(400).json({ error: "too many messages (max 100)" });
    return;
  }
  for (const m of messages) {
    if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") {
      res.status(400).json({ error: "every message must have role and string content" });
      return;
    }
    if (m.content.length > 100_000) {
      res.status(400).json({ error: "message content too long (max 100k chars)" });
      return;
    }
  }

  const { query } = await import("../lib/db.js");

  try {
    const safeTitle = (title && title.trim().length > 0
      ? title.trim()
      : `From comparison: ${model_used ?? "model"}`).slice(0, 200);

    const conv = await query<{ id: string }>(
      "INSERT INTO conversations (title) VALUES ($1) RETURNING id",
      [safeTitle],
    );
    const conversationId = conv.rows[0].id;

    // Insert each message in order. assistant_id is intentionally NULL -
    // these turns weren't owned by any specific assistant in the chat
    // sense; they came from a raw model comparison.
    const { insertMessage } = await import("../lib/messages.js");
    for (const m of messages) {
      if (m.role === "assistant") {
        await insertMessage({
          conversation_id: conversationId,
          role: m.role,
          content: m.content,
          model_used: model_used ?? null,
          privacy_tier: "cloud",
        });
      } else {
        await insertMessage({
          conversation_id: conversationId,
          role: m.role,
          content: m.content,
          privacy_tier: "cloud",
        });
      }
    }

    logEvent("info", "compare", `Branched comparison panel into conversation ${conversationId}`, {
      metadata: { model_used: model_used ?? null, message_count: messages.length },
    });

    res.json({ conversation_id: conversationId, title: safeTitle });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
