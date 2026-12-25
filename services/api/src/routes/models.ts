import { Router } from "express";
import { query } from "../lib/db.js";
import { testModelHealth, testManyModels, type HealthResult } from "../lib/model-health.js";

const router = Router();

interface ModelRow {
  id: string; name: string; provider: string; litellm_model: string; tier: string;
  capabilities: string[]; context_window: number; input_cost_per_million: string;
  output_cost_per_million: string; max_tokens: number; latency_tier: string;
  fallback: string | null; enabled: boolean; release_date: string | null;
  favorited: boolean;
  health_status: string | null;
  health_error_category: string | null;
  health_error_message: string | null;
  health_latency_ms: number | null;
  health_tested_at: string | null;
  context_health_overrides: Record<string, number> | null;
}

/**
 * Persist a single health-check result onto the model_registry row.
 * Stamps health_tested_at so the UI can show "tested 3m ago".
 */
async function persistHealthResult(name: string, r: HealthResult): Promise<void> {
  await query(
    `UPDATE model_registry
       SET health_status = $1,
           health_error_category = $2,
           health_error_message = $3,
           health_latency_ms = $4,
           health_tested_at = NOW(),
           updated_at = NOW()
     WHERE name = $5`,
    [r.status, r.error_category, r.error_message, r.latency_ms, name],
  );
}

// Aggregated dashboard endpoint - registered BEFORE /v1/models so the
// literal path wins. Returns all model data the dashboard needs in one fetch.
router.get("/v1/models/dashboard", async (_req, res) => {
  try {
    const [modelsResult, assistantsResult, routingResult, costResult, healthResult] = await Promise.all([
      // Sort favorites first so every consumer of /v1/models/dashboard
      // (chat header ModelSelector, dropdown menus) gets favorites
      // floated to the top automatically.
      // SELECT * already covers the migration-065 health columns -
      // they flow into the dashboard payload without further plumbing.
      query<ModelRow>("SELECT * FROM model_registry ORDER BY favorited DESC, tier, name"),
      query<{ model: string; slug: string; name: string; is_default: boolean; enabled: boolean }>(
        "SELECT model, slug, name, is_default, enabled FROM assistants ORDER BY model, name"
      ),
      query<{ id: string; name: string; action: Record<string, unknown>; enabled: boolean; priority: number }>(
        "SELECT id, name, action, enabled, priority FROM routing_rules ORDER BY priority"
      ),
      query<{ model_name: string; calls: string; total_input: string; total_output: string; total_cost: string }>(
        `SELECT model_name, COUNT(*) as calls,
                COALESCE(SUM(input_tokens), 0) as total_input,
                COALESCE(SUM(output_tokens), 0) as total_output,
                COALESCE(SUM(cost_usd), 0) as total_cost
         FROM cost_log WHERE status = 'success'
                         AND created_at > NOW() - interval '30 days'
         GROUP BY model_name ORDER BY total_cost DESC`
      ),
      fetch(`${process.env.LITELLM_URL ?? "http://localhost:4000"}/health/liveliness`)
        .then((r) => r.ok ? "ok" as const : "error" as const)
        .catch(() => "error" as const),
    ]);

    // Hardcoded system usage map (compile-time model assignments)
    const systemUsage = [
      { system: "Orchestrator (planning)", model: "claude-opus", tier: "frontier" },
      { system: "Weekly report narrative", model: "claude-opus", tier: "frontier" },
      { system: "Meta-Harness recommendations", model: "claude-opus", tier: "frontier" },
      { system: "Failure analysis", model: "claude-opus", tier: "frontier" },
      { system: "Fact extraction", model: "(routed)", tier: "fast" },
      { system: "AutoSkill detection", model: "(routed)", tier: "fast" },
      { system: "AutoSkill generation", model: "(routed)", tier: "balanced" },
      { system: "AutoSkill testing", model: "(routed)", tier: "balanced" },
      { system: "Conversation summarization", model: "(routed)", tier: "fast" },
    ];

    // Group assistants by model
    const assistantsByModel: Record<string, Array<{ slug: string; name: string; is_default: boolean; enabled: boolean }>> = {};
    for (const a of assistantsResult.rows) {
      if (!assistantsByModel[a.model]) assistantsByModel[a.model] = [];
      assistantsByModel[a.model].push({ slug: a.slug, name: a.name, is_default: a.is_default, enabled: a.enabled });
    }

    // Group routing rules by model reference
    const routingByModel: Record<string, Array<{ id: string; name: string; priority: number; enabled: boolean }>> = {};
    for (const r of routingResult.rows) {
      const action = r.action as Record<string, unknown>;
      const modelRef = (action.model as string) ?? (action.tier as string) ?? "default";
      if (!routingByModel[modelRef]) routingByModel[modelRef] = [];
      routingByModel[modelRef].push({ id: r.id, name: r.name, priority: r.priority, enabled: r.enabled });
    }

    // Parse cost stats
    const usageByModel: Record<string, { calls: number; input_tokens: number; output_tokens: number; cost_usd: number }> = {};
    for (const c of costResult.rows) {
      usageByModel[c.model_name] = {
        calls: parseInt(c.calls, 10),
        input_tokens: parseInt(c.total_input, 10),
        output_tokens: parseInt(c.total_output, 10),
        cost_usd: Number(c.total_cost),
      };
    }

    // v1.5.0 - pending OpenRouter candidates + last refresh time.
    // Surfaced inline so the dashboard renders the "Pending models
    // (N)" badge and "Last refreshed at …" without a second fetch.
    const pendingResult = await query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM pending_models WHERE status = 'pending'",
    );
    const pendingCount = parseInt(pendingResult.rows[0]?.count ?? "0", 10);
    const lastSnapshotResult = await query<{ fetched_at: string; staged_count: number; skipped_count: number; model_count: number; price_updates: number }>(
      "SELECT fetched_at, staged_count, skipped_count, model_count, price_updates FROM openrouter_catalog_snapshot ORDER BY fetched_at DESC LIMIT 1",
    );
    const lastSnapshot = lastSnapshotResult.rows[0] ?? null;

    // Recent price changes - newest 30 across all models. The
    // Models page can render a "↓ price dropped" callout next to a
    // card if its name appears here.
    const priceChangesResult = await query<{ model_name: string; prev_input: string; prev_output: string; new_input: string; new_output: string; changed_at: string; source: string }>(
      `SELECT model_name, prev_input, prev_output, new_input, new_output, changed_at, source
       FROM model_price_history
       ORDER BY changed_at DESC
       LIMIT 30`,
    );
    const recentPriceChanges = priceChangesResult.rows.map((r) => ({
      model_name: r.model_name,
      prev_input: r.prev_input === null ? null : Number(r.prev_input),
      prev_output: r.prev_output === null ? null : Number(r.prev_output),
      new_input: Number(r.new_input),
      new_output: Number(r.new_output),
      changed_at: r.changed_at,
      source: r.source,
    }));

    // Resolve the alias chain so the page can render "claude-opus →
    // claude-opus-4-7" next to alias rows. We compute the FIRST
    // versioned descendant for each model.name by walking the
    // litellm_model field - alias rows whose litellm_model differs
    // from name.
    const resolvedByName: Record<string, string> = {};
    for (const m of modelsResult.rows) {
      if (m.name !== m.litellm_model) resolvedByName[m.name] = m.litellm_model;
    }

    // Tag each row so the dashboard can:
    //   * skip alias rows entirely (they duplicate a versioned leaf;
    //     a row is an alias only when its litellm_model points at
    //     ANOTHER row's name - e.g. claude-opus → claude-opus-4-7).
    //     Auto-discovered OpenRouter rows where litellm_model is a
    //     routable slug like "openrouter/google/gemini-3.1-pro-preview"
    //     are NOT aliases - they're the canonical rows for that model.
    //   * split enabled vs disabled into two separate lists (the
    //     disabled list now needs an explicit re-approve action,
    //     not a passive toggle)
    const allNames = new Set(modelsResult.rows.map((m) => m.name));
    const decoratedModels = modelsResult.rows.map((m) => {
      const inputCost = Number(m.input_cost_per_million);
      const outputCost = Number(m.output_cost_per_million);
      return {
        ...m,
        input_cost_per_million: inputCost,
        output_cost_per_million: outputCost,
        is_free: inputCost === 0 && outputCost === 0 && m.provider !== "lm_studio",
        is_alias: m.name !== m.litellm_model && allNames.has(m.litellm_model),
      };
    });

    res.json({
      models: decoratedModels,
      assistants_by_model: assistantsByModel,
      routing_rules_by_model: routingByModel,
      usage_by_model: usageByModel,
      system_usage: systemUsage,
      litellm_health: healthResult,
      pending_count: pendingCount,
      last_catalog_refresh: lastSnapshot,
      resolved_by_name: resolvedByName,
      recent_price_changes: recentPriceChanges,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/models", async (_req, res) => {
  try {
    const result = await query<ModelRow>(
      `SELECT id, name, provider, litellm_model, tier, capabilities, context_window,
              input_cost_per_million, output_cost_per_million, max_tokens, latency_tier,
              fallback, enabled, release_date, favorited,
              health_status, health_error_category, health_error_message,
              health_latency_ms, health_tested_at, context_health_overrides
         FROM model_registry
         ORDER BY favorited DESC, name`,
    );

    // v1.5 - surface per-model sampling-param restrictions so the
    // dashboard can hide controls (temperature/top_p/top_k) for
    // models that reject them. The runner's sanitizer is the
    // load-bearing layer; the UI hint just spares the user from
    // setting values that get silently dropped.
    const { getUnsupportedSamplingParams } = await import("../lib/model-capabilities.js");
    res.json({
      models: result.rows.map((m) => {
        const inputCost = Number(m.input_cost_per_million);
        const outputCost = Number(m.output_cost_per_million);
        const isFree = inputCost === 0 && outputCost === 0 && m.provider !== "lm_studio";
        const unsupported = Array.from(getUnsupportedSamplingParams(m.litellm_model));
        return {
          ...m,
          input_cost_per_million: inputCost,
          output_cost_per_million: outputCost,
          is_free: isFree,
          unsupported_sampling_params: unsupported,
        };
      }),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// v1.5.0 - pending OpenRouter candidates surface for the dashboard.
//
//   GET /v1/models/pending             → list pending rows
//   POST /v1/models/pending/:id/approve → INSERT into model_registry
//                                         and mark approved
//   POST /v1/models/pending/:id/reject  → mark rejected
//   POST /v1/models/refresh-now         → enqueue an immediate
//                                         catalog refresh (no wait
//                                         for the next biweekly run)

interface PendingRow {
  id: string;
  upstream_id: string;
  proposed_name: string;
  provider: string;
  proposed_tier: string;
  proposed_input_cost: string;
  proposed_output_cost: string;
  proposed_context_window: number;
  proposed_max_tokens: number;
  proposed_litellm_model: string;
  capabilities: string[];
  metadata: Record<string, unknown>;
  status: string;
  discovered_at: string;
  proposed_release_date: string | null;
}

router.get("/v1/models/pending", async (_req, res) => {
  try {
    const result = await query<PendingRow>(
      `SELECT id, upstream_id, proposed_name, provider, proposed_tier,
              proposed_input_cost, proposed_output_cost,
              proposed_context_window, proposed_max_tokens,
              proposed_litellm_model, capabilities, metadata, status,
              discovered_at, proposed_release_date
       FROM pending_models
       WHERE status = 'pending'
       ORDER BY proposed_release_date DESC NULLS LAST, discovered_at DESC`,
    );
    res.json({
      pending: result.rows.map((r) => ({
        ...r,
        proposed_input_cost: Number(r.proposed_input_cost),
        proposed_output_cost: Number(r.proposed_output_cost),
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/models/pending/:id/approve", async (req, res) => {
  const { id } = req.params;
  try {
    const pending = await query<PendingRow>(
      "SELECT * FROM pending_models WHERE id = $1 AND status = 'pending'",
      [id],
    );
    if (pending.rows.length === 0) {
      res.status(404).json({ error: "Pending model not found" });
      return;
    }
    const p = pending.rows[0];
    await query(
      `INSERT INTO model_registry
         (name, provider, litellm_model, tier, capabilities,
          context_window, input_cost_per_million, output_cost_per_million,
          max_tokens, latency_tier, fallback, enabled, release_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL,true,$11)
       ON CONFLICT (name) DO NOTHING`,
      [
        p.proposed_name,
        p.provider,
        p.proposed_litellm_model,
        p.proposed_tier,
        p.capabilities,
        p.proposed_context_window,
        Number(p.proposed_input_cost),
        Number(p.proposed_output_cost),
        p.proposed_max_tokens,
        // Latency tier maps from cost-tier - frontier models are
        // typically slow, fast tier is fast, balanced is medium.
        p.proposed_tier === "frontier" ? "slow" : p.proposed_tier === "fast" ? "fast" : "medium",
        p.proposed_release_date,
      ],
    );
    await query(
      "UPDATE pending_models SET status = 'approved', decided_at = NOW() WHERE id = $1",
      [id],
    );
    res.json({ approved: true, name: p.proposed_name });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/models/pending/:id/reject", async (req, res) => {
  const { id } = req.params;
  try {
    const result = await query(
      "UPDATE pending_models SET status = 'rejected', decided_at = NOW() WHERE id = $1 AND status = 'pending' RETURNING id",
      [id],
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Pending model not found" }); return; }
    res.json({ rejected: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// v1.5.0 - per-row enable/disable. Flipping `enabled` propagates
// immediately because every model selector in the dashboard
// (ChatShell, Draw, Schedules, Workflows, Agents Run dialog) and
// every backend generator route (drawings/schedules/workflows)
// already gates on the column. Disabling here = invisible
// platform-wide on the next request.
router.patch("/v1/models/:name", async (req, res) => {
  const { name } = req.params;
  const body = req.body as {
    enabled?: boolean;
    favorited?: boolean;
    context_health_overrides?: Record<string, unknown> | null;
  };
  const { enabled, favorited, context_health_overrides: overridesRaw } = body;
  const hasOverrides = overridesRaw !== undefined;
  if (typeof enabled !== "boolean" && typeof favorited !== "boolean" && !hasOverrides) {
    res.status(400).json({ error: "at least one of enabled / favorited / context_health_overrides is required" });
    return;
  }
  // Normalize overrides: null clears the column; {} also clears (so the
  // model falls back to defaults). Otherwise keep only numeric green/
  // yellow/red within [0, 100] in strictly increasing order so the
  // UI can't store nonsense like green=80, yellow=20.
  let overrides: Record<string, number> | null | undefined;
  if (hasOverrides) {
    if (overridesRaw === null) {
      overrides = null;
    } else if (typeof overridesRaw === "object") {
      const next: Record<string, number> = {};
      for (const k of ["green", "yellow", "red"] as const) {
        const v = (overridesRaw as Record<string, unknown>)[k];
        if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100) next[k] = v;
      }
      const ordered = ["green", "yellow", "red"].filter((k) => k in next).map((k) => next[k]);
      for (let i = 1; i < ordered.length; i++) {
        if (ordered[i] <= ordered[i - 1]) {
          res.status(400).json({ error: "context_health_overrides must satisfy green < yellow < red" });
          return;
        }
      }
      overrides = Object.keys(next).length === 0 ? null : next;
    } else {
      res.status(400).json({ error: "context_health_overrides must be an object or null" });
      return;
    }
  }
  try {
    // Build the UPDATE dynamically - only touch the columns the
    // caller actually sent so the favorite-toggle doesn't clobber
    // the enabled flag and vice versa.
    const sets: string[] = ["updated_at = NOW()"];
    const params: unknown[] = [];
    let idx = 1;
    if (typeof enabled === "boolean") { sets.push(`enabled = $${idx++}`); params.push(enabled); }
    if (typeof favorited === "boolean") { sets.push(`favorited = $${idx++}`); params.push(favorited); }
    if (hasOverrides) { sets.push(`context_health_overrides = $${idx++}`); params.push(overrides); }
    params.push(name);
    const result = await query<{ name: string; enabled: boolean; favorited: boolean }>(
      `UPDATE model_registry SET ${sets.join(", ")} WHERE name = $${idx} RETURNING name, enabled, favorited`,
      params,
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: `Model '${name}' not found` });
      return;
    }
    // Surface a soft warning when disabling a model that another
    // row references as its fallback - the chain breaks silently
    // otherwise. We don't block the toggle; the operator may still
    // want to disable a model knowing the chain degrades.
    let warnings: string[] = [];
    if (enabled === false) {
      const refs = await query<{ name: string }>(
        "SELECT name FROM model_registry WHERE fallback = $1 AND enabled = true",
        [name],
      );
      if (refs.rows.length > 0) {
        warnings = [`${refs.rows.length} enabled model(s) reference '${name}' as fallback: ${refs.rows.map((r) => r.name).join(", ")}`];
      }
    }
    res.json({ name: result.rows[0].name, enabled: result.rows[0].enabled, favorited: result.rows[0].favorited, warnings });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Permanently remove a DISABLED model from the registry. The two-step
// disable-then-delete flow means nothing live can vanish in one tap;
// enabled rows are refused outright. Any other row that points at the
// deleted model as its fallback gets that pointer cleared so the
// router never chases a dangling name, and the response reports what
// was touched. A deleted model can resurface later as a pending
// candidate via the catalog refresher - that is intentional (delete
// means "out of my registry", not "never show me this again").
router.delete("/v1/models/:name", async (req, res) => {
  const { name } = req.params;
  try {
    const existing = await query<{ name: string; enabled: boolean }>(
      "SELECT name, enabled FROM model_registry WHERE name = $1",
      [name],
    );
    if (existing.rows.length === 0) {
      res.status(404).json({ error: `Model '${name}' not found` });
      return;
    }
    if (existing.rows[0].enabled) {
      res.status(409).json({ error: `Model '${name}' is enabled - disable it before deleting` });
      return;
    }
    const clearedFallbacks = await query<{ name: string }>(
      "UPDATE model_registry SET fallback = NULL, updated_at = NOW() WHERE fallback = $1 RETURNING name",
      [name],
    );
    await query("DELETE FROM model_registry WHERE name = $1", [name]);
    const warnings = clearedFallbacks.rows.length > 0
      ? [`Cleared the fallback pointer on ${clearedFallbacks.rows.length} model(s) that referenced '${name}': ${clearedFallbacks.rows.map((r) => r.name).join(", ")}`]
      : [];
    res.json({ deleted: name, warnings });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Bulk per-provider toggle. Used by the Models page's "Enable all" /
// "Disable all" buttons inside each provider section.
router.post("/v1/models/bulk-toggle", async (req, res) => {
  const { provider, enabled } = req.body as { provider?: string; enabled?: boolean };
  if (!provider || typeof enabled !== "boolean") {
    res.status(400).json({ error: "provider and enabled (boolean) are required" });
    return;
  }
  try {
    const result = await query<{ name: string }>(
      "UPDATE model_registry SET enabled = $1, updated_at = NOW() WHERE provider = $2 RETURNING name",
      [enabled, provider],
    );
    res.json({ provider, enabled, affected: result.rows.length, names: result.rows.map((r) => r.name) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/models/refresh-now", async (_req, res) => {
  try {
    const { taskQueue } = await import("../lib/queue.js");
    // Drop any scheduled delayed runs (matched by NAME - we don't
    // pin a stable jobId, see lib/openrouter-refresh.ts), then
    // enqueue a fresh one with delay 0. The worker handler re-arms
    // the twice-weekly schedule when this run completes.
    try {
      const delayed = await taskQueue.getDelayed(0, -1);
      for (const j of delayed) {
        if (j.name === "refresh-openrouter-catalog") await j.remove().catch(() => {});
      }
    } catch { /* ignore */ }
    await taskQueue.add("refresh-openrouter-catalog", {}, { delay: 0 });
    res.json({ enqueued: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Synchronous, multi-provider catalog refresh for the manual "Refresh from
// providers" button. Fetches each provider's live model list, flags configured
// models that no longer exist, surfaces newly-available ones, and (OpenRouter)
// stages new pending candidates + syncs prices. Catalog-only - it never sends a
// chat request, so it is fully decoupled from connection-health testing.
router.post("/v1/models/refresh-providers", async (_req, res) => {
  try {
    const { runProviderRefresh } = await import("../lib/provider-refresh.js");
    const summary = await runProviderRefresh();
    res.json(summary);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ─── Health checks (migration 065) ───────────────────────────────────
//
// User-triggered only - never run on page load. Each request POSTs a
// minimal "hi" message through the same LiteLLM funnel (and the same
// sanitizer) that real calls use, so a passing test means the model
// genuinely works for execution. Failures are categorized by
// lib/model-health.ts so the UI can render an actionable badge instead
// of dumping the raw provider error onto the user.

router.post("/v1/models/:name/health-check", async (req, res) => {
  const { name } = req.params;
  try {
    const row = await query<{ name: string; litellm_model: string; enabled: boolean }>(
      "SELECT name, litellm_model, enabled FROM model_registry WHERE name = $1",
      [name],
    );
    if (row.rows.length === 0) {
      res.status(404).json({ error: `Model '${name}' not found` });
      return;
    }
    if (!row.rows[0].enabled) {
      res.status(400).json({ error: `Model '${name}' is disabled - enable it before testing` });
      return;
    }
    const result = await testModelHealth(row.rows[0].litellm_model);
    await persistHealthResult(name, result);
    res.json({ name, ...result });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/models/health-check-all", async (req, res) => {
  const { scope } = req.body as { scope?: "enabled" | "favorited" | "failed" };
  let whereClause = "WHERE enabled = true";
  if (scope === "favorited") whereClause = "WHERE enabled = true AND favorited = true";
  else if (scope === "failed") whereClause = "WHERE enabled = true AND health_status = 'failed'";

  try {
    const rows = await query<{ name: string; litellm_model: string }>(
      `SELECT name, litellm_model FROM model_registry ${whereClause} ORDER BY favorited DESC, name`,
    );
    if (rows.rows.length === 0) {
      res.json({ tested: 0, results: [], summary: { working: 0, failed: 0 } });
      return;
    }
    // Run with concurrency=4 so we don't hammer all providers at once
    // - provider rate limits + LiteLLM internal threading both stay
    // healthy at this width. 100+ models finish in under 90s.
    const litellmNames = rows.rows.map((r) => r.litellm_model);
    const nameByLitellm: Record<string, string> = {};
    for (const r of rows.rows) nameByLitellm[r.litellm_model] = r.name;

    const results = await testManyModels(litellmNames, { concurrency: 4 });
    // Persist sequentially so we don't slam the DB pool.
    for (const r of results) {
      const registryName = nameByLitellm[r.model];
      if (registryName) await persistHealthResult(registryName, r);
    }
    const working = results.filter((r) => r.status === "working").length;
    const failed = results.filter((r) => r.status === "failed").length;
    res.json({
      tested: results.length,
      results: results.map((r) => ({
        ...r,
        registry_name: nameByLitellm[r.model] ?? r.model,
      })),
      summary: { working, failed },
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**
 * Reconcile registry against LiteLLM's actual /v1/models list.
 * Marks rows whose litellm_model isn't in the gateway as
 * health_status='failed' with category not_in_litellm_config -
 * cheap one-call alternative to running full health-check-all
 * just to discover which rows are ghosts. Also runs automatically
 * on API boot; this endpoint exposes manual re-trigger.
 */
router.post("/v1/models/sync-with-config", async (_req, res) => {
  try {
    const { syncRegistryWithLiteLLMConfig } = await import("../lib/model-config-sync.js");
    const result = await syncRegistryWithLiteLLMConfig();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/model-apis/status - which model-provider APIs have a key/URL
// configured in THIS instance. Drives the "Connected" badges on the Model
// APIs reference page so it reflects what's actually wired up, and stays
// accurate as keys are added/removed. Returns booleans only - no secrets.
router.get("/v1/model-apis/status", (_req, res) => {
  const has = (k: string) => Boolean((process.env[k] ?? "").trim());
  res.json({
    connected: {
      anthropic:    has("ANTHROPIC_API_KEY"),
      openai:       has("OPENAI_API_KEY"),
      google:       has("GOOGLE_API_KEY"),
      openrouter:   has("OPENROUTER_API_KEY"),
      xai:          has("XAI_API_KEY"),
      deepseek:     has("DEEPSEEK_API_KEY"),
      lmstudio:     has("LM_STUDIO_BASE_URL"),
      elevenlabs:   has("ELEVENLABS_API_KEY"),
      higgsfield:   has("HIGGSFIELD_API_KEY_ID"),
      mistral:      has("MISTRAL_API_KEY"),
      cohere:       has("COHERE_API_KEY"),
      "meta-llama": has("LLAMA_API_KEY"),
      qwen:         has("DASHSCOPE_API_KEY"),
      moonshot:     has("MOONSHOT_API_KEY"),
      nvidia:       has("NVIDIA_API_KEY"),
    },
  });
});

export default router;
