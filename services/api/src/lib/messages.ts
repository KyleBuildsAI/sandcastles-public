/**
 * Centralized helper for inserting a single row into the `messages` table.
 *
 * Replaces 12 previously-inline `INSERT INTO messages` sites across:
 *   - lib/executor.ts, lib/schedules.ts, lib/workflows/executor.ts
 *   - routes/chat.ts, routes/conversations.ts, routes/compare.ts,
 *     routes/tasks.ts, routes/artifacts.ts
 *
 * One known exception remains inline:
 *   - routes/conversations.ts (the `branch` endpoint) uses an
 *     `INSERT … SELECT` for atomic bulk row replication. Cannot route
 *     through this helper (single-row INSERT…VALUES, JS input). Documented
 *     at the call site.
 *
 * Refactor enables P6-3a.2's embedding capture to land at a single
 * chokepoint rather than 12 parallel sites.
 */

import { query } from "./db.js";
import { generateEmbeddingDetailed } from "./embeddings.js";
import { logEvent } from "./observability/logger.js";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";

const EMBEDDING_TIMEOUT_MS = parseInt(
  process.env.EMBEDDING_CAPTURE_TIMEOUT_MS ?? "2000",
  10,
);

export type MessageRole = "user" | "assistant" | "system";

export interface InsertMessageInput {
  // Required columns.
  conversation_id: string;
  role: MessageRole;
  content: string;

  // Optional columns - each undefined value is OMITTED from the INSERT (DB
  // default fires for `privacy_tier` NOT NULL DEFAULT 'cloud', `created_at`
  // DEFAULT NOW(), `tool_call_count` NOT NULL DEFAULT 0, etc.). Passing
  // explicit null inserts null; passing undefined skips the column entirely.
  // This distinction matters for columns with NOT NULL defaults - explicit
  // null would constraint-violate.
  task_id?: string | null;
  model_used?: string | null;
  tokens_used?: number | null;
  assistant_id?: string | null;
  privacy_tier?: string | null;
  tool_call_count?: number | null;
  created_at?: Date | string | null;

  // Optional transaction client. Forward-looking infrastructure: no current
  // caller threads a client (Phase 0 audit found zero transactional sites).
  // Present in the signature so future transactional callers don't need a
  // helper-signature change. When provided, the INSERT runs on client.query
  // and participates in the surrounding transaction; rollback rolls back
  // the message insert.
  client?: PoolClient;
}

// ─── P6-3a.2 + P6-3a.3: per-message embedding capture ───────────────────────
//
// Embedding generation happens AT WRITE TIME inside insertMessage. Hooked into
// the consolidated helper (P6-3a.1). Hard contract: embedding failures NEVER
// block message writes.
//
// P6-3a.3 added parallel local-embedding column to capture the 768-dim local
// model's output alongside the 1536-dim cloud model. SandCastles' deployment
// uses LOCAL_FIRST_ENABLED routing → most embeddings land in the local column;
// cloud column populates when workstation is unavailable or privacy demands
// cloud (currently no such config path exists, but the column is ready).
//
// Privacy translation: messages.privacy_tier values ('cloud' | 'local') don't
// match generateEmbeddingDetailed's opts.privacy enum ('required' | 'preferred').
// 'local'-tier messages MUST route to local embedding (no cloud leak); everything
// else uses default routing (which itself may local-first override per LOCAL_FIRST
// config). The dispatch by returned dimension below picks the right column pair.
//
// Field name: result.vector (NOT result.embedding) per generateEmbeddingDetailed's
// EmbeddingResult interface.

import type { EmbeddingResult } from "./embeddings.js";

export interface EmbeddingCapture {
  embedding: number[] | null;             // 1536-dim cloud
  embedding_model: string | null;
  embedding_local: number[] | null;       // 768-dim local
  embedding_local_model: string | null;
}

const EMPTY_CAPTURE: EmbeddingCapture = {
  embedding: null,
  embedding_model: null,
  embedding_local: null,
  embedding_local_model: null,
};

function shouldEmbed(input: InsertMessageInput): boolean {
  if (process.env.EMBEDDING_CAPTURE_DISABLE === "true") return false;
  if (input.role !== "user" && input.role !== "assistant") return false;
  if (typeof input.content !== "string" || input.content.trim().length === 0) return false;
  return true;
}

/**
 * Pure function: maps an embedding helper result to the appropriate column pair.
 * Exported for deterministic verification without mocking the embedding endpoint.
 *
 *   1536-dim → cloud pair (embedding, embedding_model)
 *   768-dim  → local pair (embedding_local, embedding_local_model)
 *   anything else → EMPTY_CAPTURE (caller logs warn with the actual dimension)
 *
 * Two known good dimensions per Phase 0 empirical dump: 768 (local nomic-embed)
 * and 1536 (cloud text-embedding-3-small). Any other dimension is an unexpected
 * model or model upgrade - defensive drop until a column with the right
 * dimension exists.
 */
export function dispatchByDimension(
  result: EmbeddingResult | null,
): EmbeddingCapture {
  if (!result || !result.vector) return EMPTY_CAPTURE;
  if (result.vector.length === 1536) {
    return {
      embedding: result.vector,
      embedding_model: result.model,
      embedding_local: null,
      embedding_local_model: null,
    };
  }
  if (result.vector.length === 768) {
    return {
      embedding: null,
      embedding_model: null,
      embedding_local: result.vector,
      embedding_local_model: result.model,
    };
  }
  return EMPTY_CAPTURE;
}

/** Capture an embedding for the message content. Returns an EmbeddingCapture
 *  with one of three populated states: cloud-pair, local-pair, or all-null
 *  (on skip / failure / unknown dimension). NEVER throws. */
export async function captureEmbedding(
  input: InsertMessageInput,
): Promise<EmbeddingCapture> {
  if (!shouldEmbed(input)) return EMPTY_CAPTURE;

  // Privacy translation (P6-3a.2's C1 fold preserved):
  // 'local'-tier → 'required' (must route local)
  // anything else → 'preferred' (default; may still local-first override)
  const embeddingPrivacy: "required" | "preferred" =
    input.privacy_tier === "local" ? "required" : "preferred";

  let timeoutId: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      generateEmbeddingDetailed(input.content, { privacy: embeddingPrivacy }),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error("embedding timeout")),
          EMBEDDING_TIMEOUT_MS,
        );
      }),
    ]);

    const capture = dispatchByDimension(result);

    // Orchestrator-level warn when dispatchByDimension returned empty AND we
    // actually had a vector to dispatch (i.e., unknown dimension, not just
    // null result). Pure dispatch function stays log-free.
    if (
      result?.vector &&
      capture.embedding === null &&
      capture.embedding_local === null
    ) {
      await logEvent("warn", "embedding-capture", "unknown embedding dimension", {
        metadata: {
          conversationId: input.conversation_id,
          role: input.role,
          actual_dim: result.vector.length,
          model: result.model,
        },
      });
    }

    return capture;
  } catch (err) {
    await logEvent("warn", "embedding-capture", "embedding generation failed", {
      metadata: {
        conversationId: input.conversation_id,
        role: input.role,
        err: err instanceof Error ? err.message : String(err),
      },
    });
    return EMPTY_CAPTURE;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export interface MessageRow extends QueryResultRow {
  id: string;
  conversation_id: string;
  task_id: string | null;
  role: string;
  content: string;
  model_used: string | null;
  tokens_used: number | null;
  created_at: Date;
  assistant_id: string | null;
  privacy_tier: string;
  tool_call_count: number;
  embedding: number[] | null;
  embedding_model: string | null;
  embedding_local: number[] | null;
  embedding_local_model: string | null;
}

/**
 * Insert one row into `messages`. Throws on DB failure (matches Node
 * convention and existing pool.query behavior; callers that previously
 * wrapped inline INSERTs with .catch() continue to work).
 *
 * Always RETURNING *; callers ignore the return value when they don't need
 * it. Sites that previously did `RETURNING id` or `RETURNING id, created_at`
 * still work - both fields are present on the returned row.
 *
 * Column-list build is DYNAMIC: undefined fields are omitted from the
 * INSERT statement so DB column defaults fire. This is load-bearing for:
 *   - privacy_tier NOT NULL DEFAULT 'cloud' (explicit null would fail)
 *   - created_at DEFAULT NOW() (must not drift across the 12 sites)
 *   - tool_call_count NOT NULL DEFAULT 0
 * Fixed-template INSERTs with COALESCE-style fallbacks are FORBIDDEN.
 */
export async function insertMessage(input: InsertMessageInput): Promise<MessageRow> {
  // P6-3a.2 + P6-3a.3: generate embedding BEFORE building the INSERT so it
  // lands in the same row. captureEmbedding returns EmbeddingCapture with
  // four fields - either cloud pair OR local pair OR all-null. Never both
  // pairs populated (dispatch picks one based on returned vector dimension).
  const capture = await captureEmbedding(input);

  const cols: string[] = ["conversation_id", "role", "content"];
  const vals: unknown[] = [input.conversation_id, input.role, input.content];

  const maybe = (col: keyof InsertMessageInput, value: unknown) => {
    if (value !== undefined) {
      cols.push(col as string);
      vals.push(value);
    }
  };
  maybe("task_id", input.task_id);
  maybe("model_used", input.model_used);
  maybe("tokens_used", input.tokens_used);
  maybe("assistant_id", input.assistant_id);
  maybe("privacy_tier", input.privacy_tier);
  maybe("tool_call_count", input.tool_call_count);
  maybe("created_at", input.created_at);

  // All four embedding columns ALWAYS added to the INSERT, even when all are
  // NULL. Diverges from the undefined-omit pattern for other optional columns:
  // NULL is a valid value (no embedding captured) and we want the column
  // touched on every insert for cleaner observability.
  //
  // Track indices of vector columns so we can apply the ::vector cast on
  // their placeholders only (text placeholder for plain NULL works fine -
  // Postgres accepts NULL into a vector column without a cast).
  cols.push("embedding");
  const embeddingIdx = vals.length;
  vals.push(capture.embedding ? `[${capture.embedding.join(",")}]` : null);

  cols.push("embedding_model");
  vals.push(capture.embedding_model);

  cols.push("embedding_local");
  const embeddingLocalIdx = vals.length;
  vals.push(capture.embedding_local ? `[${capture.embedding_local.join(",")}]` : null);

  cols.push("embedding_local_model");
  vals.push(capture.embedding_local_model);

  const placeholders = vals.map((_, i) => {
    if (i === embeddingIdx && capture.embedding) return `$${i + 1}::vector`;
    if (i === embeddingLocalIdx && capture.embedding_local) return `$${i + 1}::vector`;
    return `$${i + 1}`;
  });

  const sql = `INSERT INTO messages (${cols.join(", ")}) VALUES (${placeholders.join(", ")}) RETURNING *`;

  const result: QueryResult<MessageRow> = input.client
    ? await input.client.query<MessageRow>(sql, vals)
    : await query<MessageRow>(sql, vals);

  return result.rows[0];
}
