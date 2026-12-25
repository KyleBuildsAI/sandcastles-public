/**
 * Library -- a read-only, unified view over every persisted output.
 *
 * Routes:
 *   GET /v1/library    list generated/uploaded files + inline artifacts
 *
 * It is a read-time UNION over `files` and `artifacts`. Generated media
 * (image/video/music) write BOTH a `files` row and an `artifacts` row, so the
 * artifacts branch drops any artifact whose file_path already exists as a
 * files.storage_path -- the file row is the canonical copy. Inline artifacts
 * (documents, spreadsheets, html) have file_path NULL and therefore survive.
 *
 * Sizing: files carry size_bytes; inline artifacts are measured by the byte
 * length of their content (or structured_data), guarded to 0 if both are null.
 * Privacy: derived by joining conversation_id to conversations.privacy_tier,
 * defaulting to 'cloud' for the many tool-generated files that have no
 * conversation (and for any dangling reference).
 *
 * Security: sort/order map through server-side whitelists only -- raw user
 * input is NEVER interpolated into the ORDER BY clause. Every value is
 * parameterized. JWT auth is enforced globally (mounted after authMiddleware).
 */
import { Router } from "express";
import { query } from "../lib/db.js";

const router = Router();

const CATEGORIES = new Set(["all", "image", "video", "audio", "file"]);
const PRIVACY_FILTERS = new Set(["all", "standard", "private"]);

// Whitelisted ORDER BY maps. The VALUES (column + direction) are fixed,
// server-controlled strings; only a key that matches is ever used, so no user
// input reaches the SQL text. 'modified' sorts on the union's created_at.
const SORT_COLUMNS: Record<string, string> = {
  name: "name",
  modified: "created_at",
  size: "size_bytes",
};
const SORT_ORDERS: Record<string, string> = { asc: "ASC", desc: "DESC" };

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

interface LibraryRow {
  id: string;
  kind: "file" | "artifact";
  name: string;
  category: "image" | "video" | "audio" | "file";
  mime_type: string | null;
  size_bytes: number | string;
  created_at: Date;
  privacy_tier: string;
  conversation_id: string | null;
  project_id: string | null;
  serve_url: string;
  total_count: number | string;
}

router.get("/v1/library", async (req, res) => {
  const category = typeof req.query.category === "string" ? req.query.category : "all";
  const privacy = typeof req.query.privacy === "string" ? req.query.privacy : "all";
  const sort = typeof req.query.sort === "string" ? req.query.sort : "modified";
  const order = typeof req.query.order === "string" ? req.query.order : "desc";
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";

  if (!CATEGORIES.has(category)) { res.status(400).json({ error: `invalid category: ${category}` }); return; }
  if (!PRIVACY_FILTERS.has(privacy)) { res.status(400).json({ error: `invalid privacy: ${privacy}` }); return; }
  if (!(sort in SORT_COLUMNS)) { res.status(400).json({ error: `invalid sort: ${sort}` }); return; }
  if (!(order in SORT_ORDERS)) { res.status(400).json({ error: `invalid order: ${order}` }); return; }

  const limitParsed = Number.parseInt(String(req.query.limit ?? ""), 10);
  const offsetParsed = Number.parseInt(String(req.query.offset ?? ""), 10);
  const limit = Number.isFinite(limitParsed) ? Math.min(Math.max(limitParsed, 1), MAX_LIMIT) : DEFAULT_LIMIT;
  const offset = Number.isFinite(offsetParsed) && offsetParsed > 0 ? offsetParsed : 0;

  const sortColumn = SORT_COLUMNS[sort]; // whitelisted: safe to interpolate
  const sortDir = SORT_ORDERS[order];    // whitelisted: safe to interpolate

  const sql = `
    WITH lib AS (
      SELECT
        f.id::text                                                       AS id,
        'file'::text                                                     AS kind,
        COALESCE(NULLIF(f.original_filename, ''), 'Untitled')            AS name,
        CASE split_part(f.mime_type, '/', 1)
             WHEN 'image' THEN 'image' WHEN 'video' THEN 'video' WHEN 'audio' THEN 'audio'
             ELSE 'file' END                                            AS category,
        f.mime_type                                                      AS mime_type,
        f.size_bytes::bigint                                             AS size_bytes,
        f.created_at                                                     AS created_at,
        COALESCE(c.privacy_tier, 'cloud')                               AS privacy_tier,
        f.conversation_id                                                AS conversation_id,
        f.project_id                                                     AS project_id,
        '/v1/files/' || f.id::text || '/serve'                          AS serve_url
      FROM files f
      LEFT JOIN conversations c ON c.id = f.conversation_id
      WHERE f.status NOT IN ('failed', 'deleted', 'uploading', 'processing', 'pending')

      UNION ALL

      SELECT
        a.id::text                                                       AS id,
        'artifact'::text                                                 AS kind,
        COALESCE(NULLIF(a.title, ''), 'Untitled')                        AS name,
        CASE WHEN a.artifact_type = 'image' OR split_part(a.mime_type, '/', 1) = 'image' THEN 'image'
             WHEN a.artifact_type = 'video' OR split_part(a.mime_type, '/', 1) = 'video' THEN 'video'
             WHEN a.artifact_type IN ('audio', 'music') OR split_part(a.mime_type, '/', 1) = 'audio' THEN 'audio'
             ELSE 'file' END                                            AS category,
        a.mime_type                                                      AS mime_type,
        COALESCE(octet_length(COALESCE(a.content, a.structured_data::text)), 0)::bigint AS size_bytes,
        a.created_at                                                     AS created_at,
        COALESCE(c.privacy_tier, 'cloud')                               AS privacy_tier,
        a.conversation_id                                                AS conversation_id,
        a.project_id                                                     AS project_id,
        '/v1/artifacts/' || a.id::text || '/serve'                      AS serve_url
      FROM artifacts a
      LEFT JOIN conversations c ON c.id = a.conversation_id
      WHERE a.status NOT IN ('error', 'superseded', 'pending')
        AND NOT EXISTS (SELECT 1 FROM files f WHERE f.storage_path = a.file_path)
    )
    SELECT
      id, kind, name, category, mime_type, size_bytes, created_at,
      privacy_tier, conversation_id, project_id, serve_url,
      count(*) OVER() AS total_count
    FROM lib
    WHERE ($1::text = 'all' OR category = $1::text)
      AND ($2::text = '' OR name ILIKE '%' || $2::text || '%')
      AND (
        $3::text = 'all'
        OR ($3::text = 'private'  AND privacy_tier = 'local')
        OR ($3::text = 'standard' AND privacy_tier <> 'local')
      )
    ORDER BY ${sortColumn} ${sortDir}, id ASC
    LIMIT $4::int OFFSET $5::int
  `;

  try {
    const r = await query<LibraryRow>(sql, [category, q, privacy, limit, offset]);
    const total = r.rows.length > 0 ? Number(r.rows[0].total_count) : 0;
    const items = r.rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      category: row.category,
      mime_type: row.mime_type,
      size_bytes: row.size_bytes,
      created_at: row.created_at,
      privacy_tier: row.privacy_tier,
      conversation_id: row.conversation_id,
      project_id: row.project_id,
      serve_url: row.serve_url,
    }));
    res.json({ items, total, limit, offset });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
