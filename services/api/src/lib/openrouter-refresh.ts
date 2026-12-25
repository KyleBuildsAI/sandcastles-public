/**
 * OpenRouter catalog refresher (v1.5.0).
 *
 * Pulls https://openrouter.ai/api/v1/models on a biweekly cadence
 * (every 14 days, registered as a delayed BullMQ job that re-arms
 * itself at the end of each run - same pattern as backup.ts).
 *
 * For each upstream model the refresher decides one of three
 * outcomes:
 *
 *   * SKIP  - already covered by an existing model_registry row,
 *             matched either by (a) `or-<slug>` name collision OR
 *             (b) the upstream id is already served by a direct-API
 *             row's `litellm_model`.
 *   * SKIP  - brand isn't on the curated allow-list (kept lean so
 *             the dashboard picker doesn't drown in obscure models).
 *   * STAGE - INSERT into pending_models (or no-op if already there).
 *             An operator approves/rejects via the dashboard.
 *
 * The handler logs an audit row in openrouter_catalog_snapshot every
 * run, including the raw response, so a future regression can be
 * diagnosed by diffing snapshots.
 */

import { query } from "./db.js";
import { taskQueue } from "./queue.js";
import { logEvent } from "./observability/logger.js";

const OPENROUTER_CATALOG_URL = "https://openrouter.ai/api/v1/models";

// Brand allow-list - Q3 (frontier-or-curated-brand). Match is on
// the upstream id's prefix segment ("anthropic/claude-opus-4.7" →
// "anthropic"). Brands not on this list are skipped without staging.
const ALLOWED_BRANDS = new Set([
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "meta-llama",
  "qwen",
  "mistralai",
  "moonshotai",
  "x-ai",
  "nvidia",
  "microsoft",
  "cohere",
]);

// Twice-weekly cadence - every Monday and Thursday at 03:00
// Pacific. We bypass time-utils.ts's getNextOccurrenceDST helper -
// it has a sign bug where getPacificOffset() returns +7 (UTC minus
// Pacific) but the helper subtracts when it should add, landing
// targets ten hours late. Using Intl directly is unambiguous about
// what timezone we're matching and self-corrects across DST.
const TARGET_HOUR_PACIFIC = 3;
const TARGET_DOWS = new Set(["Mon", "Thu"]);

function getNextTwiceWeeklySlot(): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    weekday: "short",
    hour: "numeric",
    hourCycle: "h23",
  });
  // Scan forward starting from the next top-of-the-UTC-hour. By
  // advancing hour-by-hour we guarantee whatever instant matches
  // {Mon|Thu, 03:00 Pacific} lands at exactly :00:00.000 wall time
  // in Pacific (modulo DST transitions on the spring-forward day,
  // which would simply skip the matching hour and land on the next
  // qualifying day - acceptable for a twice-weekly cadence).
  const start = new Date();
  start.setUTCMinutes(0, 0, 0);
  start.setUTCHours(start.getUTCHours() + 1);
  for (let h = 0; h < 24 * 8; h++) {
    const t = new Date(start.getTime() + h * 60 * 60 * 1000);
    const parts = fmt.formatToParts(t);
    const dow = parts.find((p) => p.type === "weekday")?.value;
    const hr = parseInt(parts.find((p) => p.type === "hour")?.value ?? "-1", 10);
    if (hr === TARGET_HOUR_PACIFIC && dow && TARGET_DOWS.has(dow)) return t.getTime();
  }
  // Fallback: 3 days from now (should never hit - the loop covers
  // 8 days which always includes both a Monday and a Thursday).
  return Date.now() + 3 * 24 * 60 * 60 * 1000;
}

interface OpenRouterModel {
  id: string;
  name?: string;
  /** Unix epoch SECONDS - date OpenRouter first listed the model. */
  created?: number;
  context_length?: number;
  pricing?: {
    prompt?: string;       // dollars per token (e.g. "0.0000015")
    completion?: string;
    image?: string;        // > "0" → image-input billing supported
    request?: string;
    web_search?: string;   // > "0" → web search billing supported
    internal_reasoning?: string;
    input_cache_read?: string;
    input_cache_write?: string;
  };
  top_provider?: { max_completion_tokens?: number };
  architecture?: {
    modality?: string;             // e.g. "text+image->text"
    input_modalities?: string[];   // ["text","image","audio","video","file"]
    output_modalities?: string[];  // ["text","image"]
    tokenizer?: string;
  };
  supported_parameters?: string[];
}

/**
 * Derive the full capability list for a discovered model. Detects
 * every distinct capability the OR catalog exposes - modality,
 * supported parameters, pricing fields, and id-keyword inference.
 *
 * Vocabulary kept stable so the active and pending lists render with
 * consistent badges:
 *
 *   text · code · reasoning · function_calling · vision ·
 *   audio · video · image_generation · multimodal ·
 *   long_context · streaming · structured_output · json_mode ·
 *   logprobs · prompt_caching · web_search · embeddings ·
 *   deep_analysis
 */
function inferCapabilities(m: OpenRouterModel, tier: "fast" | "balanced" | "frontier"): string[] {
  const caps = new Set<string>(["text"]);
  const idLower = m.id.toLowerCase();
  const nameLower = (m.name ?? "").toLowerCase();
  const haystack = idLower + " " + nameLower;

  const modality = m.architecture?.modality ?? "";
  const inputMods = (m.architecture?.input_modalities ?? []).map((s) => s.toLowerCase());
  const outputMods = (m.architecture?.output_modalities ?? []).map((s) => s.toLowerCase());
  const params = (m.supported_parameters ?? []).map((s) => s.toLowerCase());
  const pricing = m.pricing ?? {};

  const hasImageInput = modality.includes("image") || inputMods.includes("image") || Number(pricing.image ?? "0") > 0 || haystack.includes("vision");
  if (hasImageInput) caps.add("vision");

  if (modality.includes("audio") || inputMods.includes("audio")) caps.add("audio");
  if (modality.includes("video") || inputMods.includes("video")) caps.add("video");

  // Image generation - output_modalities includes image, OR known
  // image-gen model families.
  if (outputMods.includes("image") || /(imagen|dall[-_]?e|flux|stable.?diffusion|midjourney|sdxl)/.test(haystack)) {
    caps.add("image_generation");
  }

  // Multimodal flag - any model that takes more than just text in
  // OR more than just text out gets the umbrella tag.
  if (inputMods.filter((m) => m !== "text").length > 0 || outputMods.filter((m) => m !== "text").length > 0) {
    caps.add("multimodal");
  }

  // Function calling - OR exposes `tools` in supported_parameters
  // for tool-capable models. Also infer for known tool-capable brands.
  if (params.includes("tools") || params.includes("tool_choice")) caps.add("function_calling");
  else if (/^(anthropic|openai|google|deepseek\/deepseek-v|x-ai|mistralai)/.test(idLower)) caps.add("function_calling");

  // Code - explicit coder models or major coding-leaning families.
  if (/(coder|-code\b|codellama|qwen.*coder|deepseek.*coder|devstral)/.test(haystack)) caps.add("code");

  // Reasoning - thinking/reasoning models, o-series, R1, deepseek-reasoner,
  // OR the model exposes the `reasoning`/`include_reasoning` parameter.
  if (
    /(reason|thinking|^.*o[134]\b|o[134]-|deepseek-r\d|r1\b|qwq)/.test(haystack) ||
    params.includes("reasoning") ||
    params.includes("include_reasoning") ||
    Number(pricing.internal_reasoning ?? "0") > 0
  ) caps.add("reasoning");

  // Streaming - almost universal but detected explicitly so missing
  // streaming on a row is meaningful.
  if (params.includes("stream")) caps.add("streaming");

  // Structured output - OpenAI-style response_format / json_schema,
  // Anthropic structured_outputs.
  if (params.includes("response_format") || params.includes("structured_outputs") || params.includes("json_schema")) {
    caps.add("structured_output");
  }
  if (params.includes("json_mode")) caps.add("json_mode");

  if (params.includes("logprobs") || params.includes("top_logprobs")) caps.add("logprobs");

  // Prompt caching - Anthropic and OpenAI bill cache reads/writes
  // separately when the model supports it; presence of either
  // pricing field is the unambiguous signal.
  if (Number(pricing.input_cache_read ?? "0") > 0 || Number(pricing.input_cache_write ?? "0") > 0) {
    caps.add("prompt_caching");
  }

  // Web search - OR exposes a separate web_search billing field for
  // models that integrate native web access (Perplexity, Sonar etc).
  if (Number(pricing.web_search ?? "0") > 0 || /perplexity|sonar.*online|gpt-4o-search/.test(haystack)) {
    caps.add("web_search");
  }

  // Long context - anything ≥ 200K tokens gets the badge so the
  // operator can spot models suitable for big-document workloads.
  if ((m.context_length ?? 0) >= 200_000) caps.add("long_context");

  // Embeddings - id usually has "embed" or "embedding" in the slug.
  if (/(^|[\/-])embed/.test(idLower) || haystack.includes("embedding")) caps.add("embeddings");

  // Deep analysis - frontier tier gets it implicitly (matches how
  // direct-API frontier rows are seeded).
  if (tier === "frontier") caps.add("deep_analysis");

  return Array.from(caps);
}

/** Convert OpenRouter's epoch-seconds `created` field to a YYYY-MM-DD
 * string for the proposed_release_date DATE column. Returns null if
 * the input is missing or invalid. */
function epochToDateString(epochSeconds: number | undefined): string | null {
  if (typeof epochSeconds !== "number" || !isFinite(epochSeconds) || epochSeconds <= 0) return null;
  return new Date(epochSeconds * 1000).toISOString().slice(0, 10);
}

interface OpenRouterResponse {
  data: OpenRouterModel[];
}

interface RegistryRow {
  name: string;
  litellm_model: string;
  provider: string;
}

interface PendingRow {
  proposed_name: string;
  upstream_id: string;
  proposed_release_date: string | null;
  capabilities: string[];
}

/**
 * Convert OR's per-token decimal price string into per-million-tokens
 * dollars, matching the model_registry schema (NUMERIC(10,4)).
 */
function perMillion(perToken: string | undefined): number {
  if (!perToken) return 0;
  const n = Number(perToken);
  if (!isFinite(n)) return 0;
  return Math.round(n * 1_000_000 * 10000) / 10000;
}

/**
 * Crude tier inference from cost. Frontier above $5/M output;
 * balanced between $1 and $5; fast below $1. Free models default
 * to balanced unless their context window is small.
 */
function inferTier(outputCost: number, contextWindow: number): "fast" | "balanced" | "frontier" {
  if (outputCost >= 5) return "frontier";
  if (outputCost >= 1) return "balanced";
  if (outputCost === 0 && contextWindow <= 64000) return "fast";
  return "fast";
}

/**
 * Map an OR upstream id to the proposed name in the registry. The
 * "or-" prefix mirrors the manual seeding pattern used in migration
 * 046.
 */
function proposedName(upstreamId: string): string {
  // "anthropic/claude-opus-4.7" → "or-anthropic-claude-opus-4-7"
  return ("or-" + upstreamId.replace(/[/_.]/g, "-")).toLowerCase();
}

/**
 * Pull the upstream model id portion that a direct-API row would
 * have stored in litellm_model - for dedupe.
 */
function upstreamSlug(upstreamId: string): string {
  const slash = upstreamId.indexOf("/");
  return slash >= 0 ? upstreamId.slice(slash + 1) : upstreamId;
}

export async function fetchOpenRouterCatalog(): Promise<OpenRouterModel[]> {
  const res = await fetch(OPENROUTER_CATALOG_URL, {
    headers: { "User-Agent": "sandcastles-catalog-refresh/1.5.0" },
  });
  if (!res.ok) throw new Error(`OpenRouter catalog HTTP ${res.status}`);
  const body = (await res.json()) as OpenRouterResponse;
  if (!Array.isArray(body.data)) throw new Error("OpenRouter catalog: missing data[] array");
  return body.data;
}

interface RefreshSummary {
  model_count: number;
  staged_count: number;
  skipped_count: number;
  staged: string[];   // proposed_name list
  price_updates: number;
  price_changes: Array<{ name: string; prev: [number, number]; next: [number, number] }>;
}

interface DirectRowForSync {
  name: string;
  provider: string;
  litellm_model: string;
  input_cost_per_million: string;
  output_cost_per_million: string;
}

/**
 * For each direct-API row whose litellm_model has a corresponding
 * upstream model in the OR catalog, sync the price if it has
 * changed by more than 1%. Writes a model_price_history audit row
 * for every change. Returns the count + change list for the
 * snapshot summary.
 *
 * Why we trust OR's number for direct-provider rows: OR's catalog
 * mirrors each upstream provider's published list price (they
 * proxy at-cost for paid models) - close enough for our use, and
 * crucially is fetchable without auth. ArtificialAnalysis.ai has a
 * richer dataset but their /api/v2/data/llms/models endpoint is
 * gated behind a paid API key.
 */
async function syncDirectApiPrices(models: OpenRouterModel[]): Promise<{ updated: number; changes: RefreshSummary["price_changes"] }> {
  // Build a lookup from normalized OR slug → catalog row.
  // OR ids look like "anthropic/claude-opus-4.7"; our direct rows
  // store litellm_model as "claude-opus-4-7" (dots → dashes). We
  // normalize both sides to lowercase + dashes-only for matching.
  const orByLitellmKey = new Map<string, OpenRouterModel>();
  for (const m of models) {
    if (typeof m.id !== "string" || !m.id.includes("/")) continue;
    const slash = m.id.indexOf("/");
    const slug = m.id.slice(slash + 1).replace(/\./g, "-").toLowerCase();
    orByLitellmKey.set(slug, m);
  }

  const directRows = (await query<DirectRowForSync>(
    `SELECT name, provider, litellm_model, input_cost_per_million, output_cost_per_million
     FROM model_registry
     WHERE provider IN ('anthropic','openai','gemini','google','deepseek')
       AND name = litellm_model`,
  )).rows;

  const changes: RefreshSummary["price_changes"] = [];
  for (const r of directRows) {
    const key = r.litellm_model.replace(/\./g, "-").toLowerCase();
    const orMatch = orByLitellmKey.get(key);
    if (!orMatch) continue;

    const newInput = perMillion(orMatch.pricing?.prompt);
    const newOutput = perMillion(orMatch.pricing?.completion);
    if (newInput <= 0 && newOutput <= 0) continue; // OR returned $0/$0 for a paid model - almost certainly transient/bad data

    const prevInput = Number(r.input_cost_per_million);
    const prevOutput = Number(r.output_cost_per_million);

    // Only update on a >1% delta to avoid log spam from rounding noise.
    const inputDelta = Math.abs(newInput - prevInput) / Math.max(prevInput, 0.0001);
    const outputDelta = Math.abs(newOutput - prevOutput) / Math.max(prevOutput, 0.0001);
    if (inputDelta < 0.01 && outputDelta < 0.01) continue;

    await query(
      `UPDATE model_registry
       SET input_cost_per_million = $1, output_cost_per_million = $2, updated_at = NOW()
       WHERE name = $3`,
      [newInput, newOutput, r.name],
    );
    await query(
      `INSERT INTO model_price_history
         (model_name, source, prev_input, prev_output, new_input, new_output, upstream_id)
       VALUES ($1, 'openrouter-catalog', $2, $3, $4, $5, $6)`,
      [r.name, prevInput, prevOutput, newInput, newOutput, orMatch.id],
    );
    changes.push({ name: r.name, prev: [prevInput, prevOutput], next: [newInput, newOutput] });
  }

  return { updated: changes.length, changes };
}

/**
 * Run one refresh pass. Idempotent: re-running with the same OR
 * catalog stages nothing (existing pending rows are matched on
 * proposed_name UNIQUE).
 */
export async function runCatalogRefresh(): Promise<RefreshSummary> {
  const models = await fetchOpenRouterCatalog();

  const registryRows = (await query<RegistryRow>(
    "SELECT name, litellm_model, provider FROM model_registry",
  )).rows;

  const pendingRows = (await query<PendingRow>(
    "SELECT proposed_name, upstream_id, proposed_release_date, capabilities FROM pending_models WHERE status = 'pending'",
  )).rows;

  const registryNames = new Set(registryRows.map((r) => r.name));
  const directApiUpstreams = new Set(
    registryRows
      .filter((r) => r.provider !== "openrouter" && r.provider !== "lm_studio")
      .map((r) => r.litellm_model),
  );
  // Existing-pending dedupe: only skip a row that's already been
  // hydrated by the latest refresher pass. We bump a SCHEMA_TAG here
  // every time inferCapabilities gains new signals - pending rows
  // that don't carry the tag fall through to the INSERT, whose
  // ON CONFLICT clause upserts both proposed_release_date AND
  // capabilities so the back-fill happens automatically.
  const HYDRATION_TAG = "_hydrated_v2";
  const isHydrated = (p: PendingRow): boolean =>
    p.proposed_release_date !== null && p.capabilities.includes(HYDRATION_TAG);
  const pendingFullyHydrated = new Set(pendingRows.filter(isHydrated).map((p) => p.proposed_name));
  const pendingUpstreamHydrated = new Set(pendingRows.filter(isHydrated).map((p) => p.upstream_id));

  let staged = 0;
  let skipped = 0;
  const stagedNames: string[] = [];

  for (const m of models) {
    if (typeof m.id !== "string" || !m.id.includes("/")) { skipped++; continue; }
    const brand = m.id.split("/", 1)[0];
    if (!ALLOWED_BRANDS.has(brand)) { skipped++; continue; }

    const name = proposedName(m.id);

    // Dedupe rule (Q4 hybrid):
    //   skip if `or-<slug>` already in registry
    //   skip if upstream slug is the litellm_model of a direct-API row
    //   skip if already pending
    if (registryNames.has(name)) { skipped++; continue; }
    if (directApiUpstreams.has(upstreamSlug(m.id))) { skipped++; continue; }
    if (pendingUpstreamHydrated.has(m.id) || pendingFullyHydrated.has(name)) { skipped++; continue; }

    const inputCost = perMillion(m.pricing?.prompt);
    const outputCost = perMillion(m.pricing?.completion);
    const ctx = m.context_length ?? 200000;
    const maxTok = m.top_provider?.max_completion_tokens ?? 8192;
    const tier = inferTier(outputCost, ctx);

    // Append the hydration tag so the next refresh's dedupe check
    // recognizes this row as already processed by the current
    // capability-inference version. The dashboard filters tags
    // beginning with "_" before rendering, so users never see it.
    const capabilities = [...inferCapabilities(m, tier), "_hydrated_v2"];

    await query(
      `INSERT INTO pending_models
         (upstream_id, proposed_name, provider, proposed_tier,
          proposed_input_cost, proposed_output_cost, proposed_context_window,
          proposed_max_tokens, proposed_litellm_model, capabilities, metadata,
          proposed_release_date)
       VALUES ($1,$2,'openrouter',$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (proposed_name) DO UPDATE SET
         proposed_release_date = EXCLUDED.proposed_release_date,
         capabilities          = EXCLUDED.capabilities`,
      [
        m.id,
        name,
        tier,
        inputCost,
        outputCost,
        ctx,
        maxTok,
        name,
        capabilities,
        JSON.stringify({ display_name: m.name ?? null, brand }),
        epochToDateString(m.created),
      ],
    );
    staged++;
    stagedNames.push(name);
  }

  // Sync prices on existing direct-API rows. Runs AFTER staging so
  // a fresh-deploy catalog refresh both stages new candidates AND
  // catches any price drops on the rows already in the registry.
  const priceSync = await syncDirectApiPrices(models).catch((err) => {
    logEvent("warn", "openrouter_refresh", `Price sync pass failed: ${err instanceof Error ? err.message : err}`);
    return { updated: 0, changes: [] as RefreshSummary["price_changes"] };
  });

  await query(
    `INSERT INTO openrouter_catalog_snapshot
       (raw, model_count, staged_count, skipped_count, price_updates)
     VALUES ($1,$2,$3,$4,$5)`,
    [JSON.stringify({ data: models }), models.length, staged, skipped, priceSync.updated],
  );

  // Each snapshot stores the full OpenRouter catalog (~120KB of jsonb), so this
  // audit table grew unbounded (it had reached 342 rows / ~40MB). Keep only the
  // most recent snapshots - the audit trail's value is recency, not depth.
  await query(
    `DELETE FROM openrouter_catalog_snapshot
      WHERE id NOT IN (SELECT id FROM openrouter_catalog_snapshot ORDER BY fetched_at DESC LIMIT 30)`,
  );

  logEvent(
    "info",
    "openrouter_refresh",
    `OpenRouter catalog refresh: ${models.length} upstream / staged ${staged} / skipped ${skipped} / synced ${priceSync.updated} price change(s)`,
    { metadata: { staged_names: stagedNames, price_changes: priceSync.changes } },
  );

  return {
    model_count: models.length,
    staged_count: staged,
    skipped_count: skipped,
    staged: stagedNames,
    price_updates: priceSync.updated,
    price_changes: priceSync.changes,
  };
}

/**
 * Register the next twice-weekly run as a delayed BullMQ job. The
 * handler in lib/worker.ts re-arms by calling this function again
 * at the end of each run.
 *
 * IMPORTANT: this function intentionally does NOT pin a stable
 * `jobId`. The handler runs with the previous job still in "active"
 * state - calling `getJob(jobId).remove()` from inside the handler
 * throws, the catch swallows it, and then `add(...)` no-ops because
 * BullMQ ignores duplicate jobIds. The result was zero successful
 * re-arms across three deploys (verified empirically). Dropping the
 * stable jobId and pruning by NAME at re-arm time is the simplest
 * fix that works regardless of where the call originates from.
 *
 * Pass `initialDelayMs` to override (e.g. `0` from the dashboard's
 * "Refresh now" button, or 5 minutes on first startup).
 */
export async function scheduleOpenRouterRefresh(initialDelayMs?: number): Promise<void> {
  const delay = initialDelayMs ?? Math.max(0, getNextTwiceWeeklySlot() - Date.now());

  // Prune any already-delayed runs with the same job NAME so we
  // don't accumulate. Active/completed jobs are left alone - they
  // belong to the in-flight or just-finished cycle.
  try {
    const delayed = await taskQueue.getDelayed(0, -1);
    for (const j of delayed) {
      if (j.name === "refresh-openrouter-catalog") await j.remove().catch(() => {});
    }
  } catch { /* ignore */ }

  await taskQueue.add("refresh-openrouter-catalog", {}, { delay });

  logEvent(
    "info",
    "openrouter_refresh",
    `Next OpenRouter catalog refresh scheduled in ${Math.round(delay / 1000 / 60 / 60)}h`,
  );
}
