/**
 * Image generation route - POST /v1/images/generate
 *
 * Body:
 *   { prompt: string, model?: "openai"|"gemini"|"auto",
 *     size?: "1024x1024"|"1792x1024"|"1024x1792",
 *     conversation_id?: string, message_id?: string,
 *     project_id?: string }
 *
 * Behavior:
 *   1. Calls the chosen provider (or auto-picks).
 *   2. Persists the PNG into the `files` table under
 *      /workspace/files/<yyyy>/<mm>/<file_id>.png so it gets a stable
 *      /v1/files/:id/serve URL.
 *   3. Creates an `image` artifact tied to the conversation so the
 *      Canvas auto-opens with the result.
 *   4. Returns { file, artifact_id } - the chat composer uses these
 *      to render an attachment bubble + open Canvas.
 */
import { Router } from "express";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";
import { generateImage, ImageProviderError, SUPPORTED_PROVIDERS } from "../lib/images/generate.js";

const router = Router();
const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";

router.post("/v1/images/generate", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const provider = (typeof body.model === "string" && (SUPPORTED_PROVIDERS as readonly string[]).includes(body.model))
    ? (body.model as "openai" | "gemini" | "auto")
    : "auto";
  const size = (body.size === "1792x1024" || body.size === "1024x1792") ? body.size : "1024x1024";
  const conversation_id = typeof body.conversation_id === "string" && UUID_REGEX.test(body.conversation_id)
    ? body.conversation_id : null;
  const project_id = typeof body.project_id === "string" && UUID_REGEX.test(body.project_id)
    ? body.project_id : null;
  const message_id = typeof body.message_id === "string" && UUID_REGEX.test(body.message_id)
    ? body.message_id : null;
  if (!prompt) { res.status(400).json({ error: "prompt is required" }); return; }

  let result;
  try {
    result = await generateImage({ prompt, provider, size });
  } catch (err) {
    if (err instanceof ImageProviderError) {
      const status = err.status >= 400 ? err.status : 502;
      res.status(status).json({ error: err.message, provider: err.provider });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    return;
  }

  try {
    // Persist into the files table for stable URL + reuse.
    const now = new Date();
    const subdir = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}`;
    const dir = join(WORKSPACE_DIR, "files", subdir);
    await mkdir(dir, { recursive: true });

    // Synthesize a friendly filename from the first ~40 chars of the
    // prompt; UUID prefix prevents collisions.
    const safeName = prompt.replace(/[^a-zA-Z0-9 _-]+/g, "").trim().slice(0, 40).replace(/\s+/g, "_") || "image";
    const fileNameBase = `${safeName}.png`;

    const insert = await query<{ id: string }>(
      `INSERT INTO files (
         conversation_id, project_id,
         original_filename, stored_filename, mime_type, file_extension,
         size_bytes, storage_path, scope, status, metadata, created_by
       ) VALUES ($1,$2,$3,'__pending__',$4,'png',$5,'__pending__','chat','ready',$6,'system')
       RETURNING id`,
      [conversation_id, project_id,
       fileNameBase, result.mime, result.bytes.length,
       JSON.stringify({ provider: result.provider, model: result.model, prompt, size })],
    );
    const fileId = insert.rows[0].id;
    const stored = `${fileId}__${fileNameBase}`;
    const relPath = `files/${subdir}/${stored}`;
    const absPath = join(WORKSPACE_DIR, relPath);
    await writeFile(absPath, result.bytes);

    const fileRow = await query<{
      id: string; original_filename: string; mime_type: string; size_bytes: string | number;
      storage_path: string; status: string;
    }>(
      `UPDATE files SET stored_filename = $1, storage_path = $2 WHERE id = $3 RETURNING *`,
      [stored, relPath, fileId],
    );

    // Best-effort artifact creation - only if the request had a
    // conversation_id, since the artifact table requires one.
    let artifact_id: string | null = null;
    if (conversation_id) {
      const art = await query<{ id: string }>(
        `INSERT INTO artifacts (
           conversation_id, message_id, project_id, title,
           file_path, content,
           artifact_type, mime_type, renderer_type,
           is_previewable, is_editable, auto_open_preference,
           created_by, status
         ) VALUES ($1,$2,$3,$4,$5,NULL,'image',$6,'image',true,false,'auto','system','ready')
         RETURNING id`,
        [conversation_id, message_id, project_id,
         `Image · ${prompt.slice(0, 80)}`,
         relPath, result.mime],
      );
      artifact_id = art.rows[0].id;
    }

    res.status(201).json({
      file: fileRow.rows[0],
      artifact_id,
      provider: result.provider,
      model: result.model,
      url: `/v1/files/${fileId}/serve`,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
