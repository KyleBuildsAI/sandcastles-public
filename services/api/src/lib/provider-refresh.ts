/**
 * Provider catalog refresh - generalizes the OpenRouter-only refresh to
 * every configured provider.
 *
 * For each provider that has a usable API key, fetch its LIVE model list and:
 *   - flag-dead:  enabled model_registry rows whose upstream model is no
 *                 longer offered by the provider (catalog drift - this is what
 *                 would have caught gemini-3.1-pro / dead OpenRouter free rows).
 *   - available:  upstream models the provider offers that are not configured
 *                 yet (so the user sees the real, current model names).
 *   - OpenRouter additionally runs the existing rich staging (pending_models
 *     + price sync) via runCatalogRefresh().
 *
 * Providers without a key/URL in this process (deepseek, anthropic, lm_studio
 * unless configured) are skipped with a clear reason rather than failing.
 *
 * This is intentionally a CATALOG operation only - it never sends a chat
 * request, so it is fully decoupled from connection-health testing.
 */
import { query } from "./db.js";
import { fetchOpenRouterCatalog, runCatalogRefresh } from "./openrouter-refresh.js";
import { logEvent } from "./observability/logger.js";

const LITELLM_URL = process.env.LITELLM_URL ?? "http://localhost:4000";
const LITELLM_API_KEY = process.env.LITELLM_API_KEY ?? "";
const FETCH_TIMEOUT_MS = 15_000;

export interface ProviderResult {
  provider: string;
  ok: boolean;
  key_present: boolean;
  skip_reason: string | null;
  live_count: number;
  configured_count: number;
  flagged_dead: string[];   // registry model NAMES whose upstream is gone
  new_available: string[];  // upstream ids offered but not configured (sample)
  staged: number;           // OpenRouter only: new pending candidates staged
}

export interface ProviderRefreshSummary {
  providers: ProviderResult[];
  total_flagged: number;
  total_staged: number;
}

function withTimeout(ms: number): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, done: () => clearTimeout(t) };
}

/** alias (model_name) -> upstream litellm_params.model, from LiteLLM /model/info. */
async function fetchLitellmModelMap(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const { signal, done } = withTimeout(FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${LITELLM_URL}/model/info`, {
      headers: { Authorization: `Bearer ${LITELLM_API_KEY}` },
      signal,
    });
    if (!res.ok) return map;
    const body = (await res.json()) as { data?: Array<{ model_name?: string; litellm_params?: { model?: string } }> };
    for (const row of body.data ?? []) {
      if (row.model_name && row.litellm_params?.model) map.set(row.model_name, row.litellm_params.model);
    }
  } catch { /* mapping best-effort */ } finally { done(); }
  return map;
}

/** Normalize an upstream litellm model id to its comparable leaf for a provider. */
function normalizeUpstream(provider: string, upstream: string): string {
  const u = upstream.toLowerCase();
  if (provider === "openrouter") return u.replace(/^openrouter\//, "");
  if (provider === "google" || provider === "gemini") return u.replace(/^(gemini|google)\//, "").replace(/^models\//, "");
  if (provider === "openai") return u.replace(/^openai\//, "");
  return u.replace(/^[a-z0-9_-]+\//, "");
}

// ── Live provider fetchers: return a Set of normalized live model ids ──────

async function fetchOpenRouterLive(): Promise<Set<string>> {
  const models = await fetchOpenRouterCatalog();
  return new Set(models.map((m) => String(m.id).toLowerCase()).filter(Boolean));
}

async function fetchGoogleLive(): Promise<Set<string>> {
  const key = process.env.GOOGLE_API_KEY ?? "";
  if (!key) throw new Error("GOOGLE_API_KEY not configured");
  const { signal, done } = withTimeout(FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${key}&pageSize=1000`, { signal });
    if (!res.ok) throw new Error(`Google models HTTP ${res.status}`);
    const body = (await res.json()) as { models?: Array<{ name?: string; supportedGenerationMethods?: string[] }> };
    const set = new Set<string>();
    for (const m of body.models ?? []) {
      if (!m.name) continue;
      if (!(m.supportedGenerationMethods ?? []).includes("generateContent")) continue;
      set.add(m.name.replace(/^models\//, "").toLowerCase());
    }
    return set;
  } finally { done(); }
}

async function fetchOpenAILive(): Promise<Set<string>> {
  const key = process.env.OPENAI_API_KEY ?? "";
  if (!key) throw new Error("OPENAI_API_KEY not configured");
  const { signal, done } = withTimeout(FETCH_TIMEOUT_MS);
  try {
    const res = await fetch("https://api.openai.com/v1/models", {
      headers: { Authorization: `Bearer ${key}` },
      signal,
    });
    if (!res.ok) throw new Error(`OpenAI models HTTP ${res.status}`);
    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    return new Set((body.data ?? []).map((m) => String(m.id ?? "").toLowerCase()).filter(Boolean));
  } finally { done(); }
}

/** Is an OpenAI id plausibly a chat-completion model (vs embeddings/audio/image)? */
function isOpenAIChatModel(id: string): boolean {
  return /^(gpt-|o[0-9]|chatgpt-)/.test(id) && !/(embedding|audio|tts|whisper|image|dall-e|moderation|realtime|transcribe)/.test(id);
}

// DeepSeek exposes an OpenAI-compatible /models endpoint.
async function fetchDeepseekLive(): Promise<Set<string>> {
  const key = process.env.DEEPSEEK_API_KEY ?? "";
  if (!key) throw new Error("DEEPSEEK_API_KEY not configured");
  const { signal, done } = withTimeout(FETCH_TIMEOUT_MS);
  try {
    const res = await fetch("https://api.deepseek.com/models", {
      headers: { Authorization: `Bearer ${key}` },
      signal,
    });
    if (!res.ok) throw new Error(`DeepSeek models HTTP ${res.status}`);
    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    return new Set((body.data ?? []).map((m) => String(m.id ?? "").toLowerCase()).filter(Boolean));
  } finally { done(); }
}

// Anthropic's /v1/models is cursor-paginated (limit<=1000, has_more + last_id).
async function fetchAnthropicLive(): Promise<Set<string>> {
  const key = process.env.ANTHROPIC_API_KEY ?? "";
  if (!key) throw new Error("ANTHROPIC_API_KEY not configured");
  const set = new Set<string>();
  let afterId: string | undefined;
  for (let page = 0; page < 10; page++) {
    const { signal, done } = withTimeout(FETCH_TIMEOUT_MS);
    try {
      const url = `https://api.anthropic.com/v1/models?limit=1000${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ""}`;
      const res = await fetch(url, {
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
        signal,
      });
      if (!res.ok) throw new Error(`Anthropic models HTTP ${res.status}`);
      const body = (await res.json()) as { data?: Array<{ id?: string }>; has_more?: boolean; last_id?: string };
      for (const m of body.data ?? []) { if (m.id) set.add(String(m.id).toLowerCase()); }
      if (!body.has_more || !body.last_id) break;
      afterId = body.last_id;
    } finally { done(); }
  }
  return set;
}

// LM Studio runs on the workstation and exposes an OpenAI-compatible /v1/models.
// When the workstation is asleep the fetch throws, which the per-provider error
// handling records WITHOUT flagging models dead (so an offline box is not drift).
async function fetchLmStudioLive(): Promise<Set<string>> {
  const base = (process.env.LM_STUDIO_BASE_URL ?? "").replace(/\/+$/, "");
  if (!base) throw new Error("LM_STUDIO_BASE_URL not configured");
  const { signal, done } = withTimeout(FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${base}/v1/models`, { signal });
    if (!res.ok) throw new Error(`LM Studio models HTTP ${res.status}`);
    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    return new Set((body.data ?? []).map((m) => String(m.id ?? "").toLowerCase()).filter(Boolean));
  } finally { done(); }
}

interface ProviderSpec {
  provider: string;
  envKey: string | null;             // env var that must be set, or null if none needed
  fetchLive: () => Promise<Set<string>>;
  isInteresting?: (liveId: string) => boolean; // filter for new_available suggestions
  richStaging?: boolean;             // OpenRouter: also run runCatalogRefresh()
}

const SPECS: ProviderSpec[] = [
  { provider: "openrouter", envKey: "OPENROUTER_API_KEY", fetchLive: fetchOpenRouterLive, richStaging: true },
  { provider: "google", envKey: "GOOGLE_API_KEY", fetchLive: fetchGoogleLive },
  { provider: "openai", envKey: "OPENAI_API_KEY", fetchLive: fetchOpenAILive, isInteresting: isOpenAIChatModel },
  { provider: "deepseek", envKey: "DEEPSEEK_API_KEY", fetchLive: fetchDeepseekLive },
  { provider: "anthropic", envKey: "ANTHROPIC_API_KEY", fetchLive: fetchAnthropicLive },
  { provider: "lm_studio", envKey: "LM_STUDIO_BASE_URL", fetchLive: fetchLmStudioLive },
];

/** Provider names in model_registry that map to a given spec provider. */
function registryProvidersFor(spec: string): string[] {
  if (spec === "google") return ["google", "gemini"];
  return [spec];
}

export async function runProviderRefresh(): Promise<ProviderRefreshSummary> {
  const litellmMap = await fetchLitellmModelMap();
  const results: ProviderResult[] = [];

  for (const spec of SPECS) {
    const keyPresent = spec.envKey ? Boolean((process.env[spec.envKey] ?? "").trim()) : true;
    const base: ProviderResult = {
      provider: spec.provider, ok: false, key_present: keyPresent, skip_reason: null,
      live_count: 0, configured_count: 0, flagged_dead: [], new_available: [], staged: 0,
    };

    if (!keyPresent) {
      results.push({ ...base, skip_reason: `${spec.envKey} not configured` });
      continue;
    }

    try {
      // OpenRouter: run the existing rich staging (pending + price sync) first.
      if (spec.richStaging) {
        try {
          const r = await runCatalogRefresh();
          base.staged = r.staged_count;
        } catch (err) {
          logEvent("warn", "model-refresh", `OpenRouter rich staging failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const live = await spec.fetchLive();
      base.live_count = live.size;

      const regProviders = registryProvidersFor(spec.provider);
      const rows = (await query<{ name: string; litellm_model: string }>(
        `SELECT name, litellm_model FROM model_registry WHERE enabled = true AND provider = ANY($1::text[])`,
        [regProviders],
      )).rows;
      base.configured_count = rows.length;

      const configuredLeaves = new Set<string>();
      for (const row of rows) {
        // Resolve the row's upstream model id via LiteLLM's alias map. If the
        // alias isn't in the live LiteLLM config we can't determine an upstream
        // id, so we SKIP rather than false-flag: that drift is a registry/config
        // ghost (covered by POST /v1/models/sync-with-config), not a provider
        // removal. Falling back to the alias string here would compare e.g.
        // "or-anthropic-claude-opus-4-8" against upstream ids it can never match.
        const upstream = litellmMap.get(row.litellm_model);
        if (!upstream) continue;
        const leaf = normalizeUpstream(spec.provider, upstream);
        configuredLeaves.add(leaf);
        if (!live.has(leaf)) base.flagged_dead.push(row.name);
      }

      // Models the provider offers that we have not configured (sample).
      const newAvail: string[] = [];
      for (const id of live) {
        if (configuredLeaves.has(id)) continue;
        if (spec.isInteresting && !spec.isInteresting(id)) continue;
        newAvail.push(id);
      }
      newAvail.sort();
      base.new_available = newAvail.slice(0, 40);

      base.ok = true;
      results.push(base);
    } catch (err) {
      results.push({ ...base, ok: false, skip_reason: err instanceof Error ? err.message : String(err) });
    }
  }

  const total_flagged = results.reduce((s, r) => s + r.flagged_dead.length, 0);
  const total_staged = results.reduce((s, r) => s + r.staged, 0);

  logEvent("info", "model-refresh", `Provider refresh: ${total_staged} staged, ${total_flagged} flagged-dead across ${results.filter((r) => r.ok).length} providers`, {
    metadata: { providers: results.map((r) => ({ p: r.provider, ok: r.ok, flagged: r.flagged_dead.length, staged: r.staged, skip: r.skip_reason })) },
  });

  return { providers: results, total_flagged, total_staged };
}
