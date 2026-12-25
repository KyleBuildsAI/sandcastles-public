import { query } from "./db.js";
import { config } from "./config/env.js";
import { getWorkstationManager } from "./workstation-manager.js";
import { childLogger } from "./observability/pino-logger.js";

const embedLog = childLogger({ component: "embeddings" });

const LITELLM_URL = config.LITELLM_URL;
const LITELLM_API_KEY = config.LITELLM_API_KEY;
const EMBEDDING_MODEL = config.EMBEDDING_MODEL ?? "";
const LOCAL_EMBEDDING_MODEL = process.env.LOCAL_EMBEDDING_MODEL ?? "local-nomic-embed";
const LOCAL_FIRST_ENABLED = (process.env.LOCAL_FIRST_ENABLED ?? "true").toLowerCase() !== "false";
const LOCAL_FIRST_EMBEDDING_POLICY = process.env.LOCAL_FIRST_EMBEDDING_POLICY ?? "prefer_local";
const MAX_TEXT_LENGTH = 8000;

export interface EmbeddingResult {
  vector: number[];
  model: string;
}

export interface GenerateEmbeddingOpts {
  privacy?: "required" | "preferred";
  /**
   * P6-3b: bypass routing logic and force a specific embedding model. Used by
   * callers (currently searchMessageHistory) that need to generate vectors in
   * a specific dimensional space regardless of LOCAL_FIRST_ENABLED config or
   * workstation availability.
   *
   *   'local' → LOCAL_EMBEDDING_MODEL (768-dim). Throws if workstation
   *             unavailable (matches the privacy='required' contract).
   *   'cloud' → cloud EMBEDDING_MODEL (1536-dim). Returns null when
   *             embeddings are disabled. No local-first attempt.
   *
   * When unset (default), normal routing applies (privacy + LOCAL_FIRST_*
   * config). Existing callers unchanged - modelOverride is purely additive.
   */
  modelOverride?: "local" | "cloud";
}

export function isEmbeddingEnabled(): boolean {
  return EMBEDDING_MODEL.length > 0 && (process.env.OPENAI_API_KEY ?? "").length > 0;
}

/**
 * Generate an embedding. Privacy semantics mirror chatCompletion:
 *   - "required":  routes to LOCAL_EMBEDDING_MODEL via the workstation. If
 *                  the workstation is unavailable, throws a clear error
 *                  matching the Private Mode pattern from chat completions.
 *                  No silent fallback to OpenAI.
 *   - undefined or "preferred": preserves historical behavior (OpenAI via
 *                  EMBEDDING_MODEL). Returns null when embeddings are
 *                  disabled, like before.
 *
 * Returns null when embeddings are disabled (legacy API).
 */
export async function generateEmbedding(
  text: string,
  opts?: GenerateEmbeddingOpts
): Promise<number[] | null> {
  const result = await generateEmbeddingDetailed(text, opts);
  return result?.vector ?? null;
}

/**
 * Same as generateEmbedding but returns the model used so callers can
 * record it on the row (for leak audits later).
 */
export async function generateEmbeddingDetailed(
  text: string,
  opts?: GenerateEmbeddingOpts
): Promise<EmbeddingResult | null> {
  const truncated = text.substring(0, MAX_TEXT_LENGTH);

  // B1: explicit modelOverride bypasses ALL routing logic (privacy + LOCAL_FIRST).
  // Checked BEFORE the privacy branch so an explicit override wins over
  // privacy='required' if both are passed (shouldn't happen - callers pick one).
  if (opts?.modelOverride === "local") {
    const wm = getWorkstationManager();
    const available = await wm.waitForAvailable();
    if (!available) {
      throw new Error("Local inference unavailable. The workstation is not powered on.");
    }
    return postEmbedding(LOCAL_EMBEDDING_MODEL, truncated);
  }
  if (opts?.modelOverride === "cloud") {
    if (!isEmbeddingEnabled()) return null;
    return postEmbedding(EMBEDDING_MODEL, truncated);
  }

  if (opts?.privacy === "required") {
    const wm = getWorkstationManager();
    const available = await wm.waitForAvailable();
    if (!available) {
      throw new Error("Local inference unavailable. The workstation is not powered on.");
    }
    return postEmbedding(LOCAL_EMBEDDING_MODEL, truncated);
  }

  // Local-first embedding policy: when the workstation is up and the
  // policy is "prefer_local" (the default), route non-private embeddings
  // to LOCAL_EMBEDDING_MODEL; fall back to cloud when the workstation
  // is down. Privacy-required is handled above and bypasses this branch.
  if (LOCAL_FIRST_ENABLED && LOCAL_FIRST_EMBEDDING_POLICY === "prefer_local") {
    const wm = getWorkstationManager();
    if (wm.isAvailable()) {
      const result = await postEmbedding(LOCAL_EMBEDDING_MODEL, truncated);
      if (result) return result;
      // local embedding call failed unexpectedly - fall through to cloud
    }
  }

  if (!isEmbeddingEnabled()) return null;
  return postEmbedding(EMBEDDING_MODEL, truncated);
}

async function postEmbedding(model: string, input: string): Promise<EmbeddingResult | null> {
  try {
    const response = await fetch(`${LITELLM_URL}/v1/embeddings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${LITELLM_API_KEY}`,
      },
      body: JSON.stringify({ model, input }),
    });

    if (!response.ok) {
      const err = await response.text();
      embedLog.error({ model, error: err }, "Embedding generation failed");
      return null;
    }

    const data = await response.json() as {
      data: Array<{ embedding: number[] }>;
    };

    const vector = data.data?.[0]?.embedding;
    return vector ? { vector, model } : null;
  } catch (err) {
    embedLog.error({ model, err }, "Embedding generation error");
    return null;
  }
}

// C1: Whitelist allowed table names to prevent SQL injection via the
// interpolated table parameter in searchSimilar().
const ALLOWED_TABLES = new Set(["tasks", "facts", "skills"]);

export async function searchSimilar(
  table: string,
  queryText: string,
  limit = 10,
  opts?: { privacy?: "required" | "preferred" }
): Promise<Array<{ id: string; score: number }>> {
  if (!ALLOWED_TABLES.has(table)) throw new Error(`Invalid table: ${table}`);
  // ALLOWED_TABLES (tasks/facts/skills) all use the 1536-dim cloud `embedding`
  // column, so the query vector must be cloud (1536) too: the local-first
  // default (768) throws a dimension mismatch against the HNSW index. A
  // privacy='required' query skips the cloud embed (no leak) and falls through
  // to the tsvector branch below.
  const embedding = opts?.privacy === "required"
    ? null
    : await generateEmbedding(queryText, { modelOverride: "cloud" });

  // Cloud-bound callers must not see rows tagged privacy_tier='local'.
  // Private callers can see everything.
  const privacyFilter = opts?.privacy === "required"
    ? ""
    : table === "skills" ? "" : "AND privacy_tier <> 'local'";

  if (embedding) {
    const vectorStr = `[${embedding.join(",")}]`;
    const result = await query<{ id: string; score: number }>(
      `SELECT id, 1 - (embedding <=> $1::vector) AS score
       FROM ${table}
       WHERE embedding IS NOT NULL ${privacyFilter}
       ORDER BY embedding <=> $1::vector
       LIMIT $2`,
      [vectorStr, limit]
    );
    return result.rows;
  }

  // Fulltext search fallback
  const result = await query<{ id: string; score: number }>(
    `SELECT id, ts_rank(search_vector, plainto_tsquery('english', $1)) AS score
     FROM ${table}
     WHERE search_vector @@ plainto_tsquery('english', $1) ${privacyFilter}
     ORDER BY score DESC
     LIMIT $2`,
    [queryText, limit]
  );
  return result.rows;
}
