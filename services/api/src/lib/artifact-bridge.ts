/**
 * Shared helpers for non-dashboard surfaces (Telegram, Discord, etc.)
 * that need to render artifacts without a publicly-reachable API.
 *
 * loadArtifactBytes(id):
 *   Resolves an artifact id to its bytes + filename. Handles both
 *   inline-content artifacts (content column) and file-backed ones
 *   (file_path under the project's folder_path or under the workspace
 *   files/ tree, which is how image_generate persists). Returns null
 *   when the artifact is missing or has no body.
 *
 * dashboardArtifactUrl(id, base):
 *   Builds a deep-link to the dashboard for an artifact. When no
 *   public base URL is configured, returns a relative path so the
 *   user at least sees the link shape.
 */
import { resolve, basename } from "node:path";
import { readFile } from "node:fs/promises";
import { query } from "./db.js";

const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";

interface ArtifactBytes {
  buffer: Buffer;
  filename: string;
  mime: string;
}

interface ArtifactRow {
  id: string;
  title: string;
  file_path: string | null;
  content: string | null;
  mime_type: string | null;
  artifact_type: string;
  project_id: string | null;
  folder_path: string | null;
}

export async function loadArtifactBytes(artifactId: string): Promise<ArtifactBytes | null> {
  try {
    const r = await query<ArtifactRow>(
      `SELECT a.id, a.title, a.file_path, a.content, a.mime_type, a.artifact_type, a.project_id,
              p.folder_path
         FROM artifacts a LEFT JOIN projects p ON p.id = a.project_id
        WHERE a.id = $1 AND a.status != 'deleted'`,
      [artifactId],
    );
    if (r.rows.length === 0) return null;
    const a = r.rows[0];
    const filename = sanitizeFilename(a.title || "artifact");

    if (a.content !== null) {
      return {
        buffer: Buffer.from(a.content, "utf8"),
        filename,
        mime: a.mime_type ?? "text/plain; charset=utf-8",
      };
    }
    if (!a.file_path) return null;

    // image_generate writes under /workspace/files/<yyyy>/<mm>/...
    // and stores `files/yyyy/mm/<id>__name.png` in artifacts.file_path.
    // Project-saved artifacts use a relative path under the project's
    // folder_path. Try both - workspace first since image_generate
    // is the most common producer of artifact bytes used here.
    const candidates: string[] = [];
    candidates.push(resolve(WORKSPACE_DIR, a.file_path.replace(/^\/+/, "")));
    if (a.folder_path) {
      candidates.push(resolve(a.folder_path, a.file_path.replace(/^\/+/, "")));
    }
    for (const abs of candidates) {
      try {
        const buf = await readFile(abs);
        return {
          buffer: buf,
          filename,
          mime: a.mime_type ?? "application/octet-stream",
        };
      } catch { /* try next candidate */ }
    }
    return null;
  } catch {
    return null;
  }
}

export function dashboardArtifactUrl(artifactId: string, base: string): string {
  const trimmed = base.replace(/\/+$/, "");
  return `${trimmed}/?artifact=${artifactId}`;
}

function sanitizeFilename(name: string): string {
  return basename(name).replace(/[^a-zA-Z0-9._\- ]+/g, "_").trim().slice(0, 120) || "artifact";
}
