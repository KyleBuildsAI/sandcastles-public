import { query } from "../db.js";
import { executeWorkflow } from "./executor.js";
import { logEvent } from "../observability/logger.js";

interface FireOpts {
  fileId: string;
  originalFilename: string;
  storedFilename: string;
  storagePath: string;
  mimeType: string;
  sizeBytes: number;
  scope: string;
  conversationId: string | null;
  projectId: string | null;
}

interface MatchedSub {
  id: string;
  workflow_id: string;
  trigger_node_id: string;
  path_glob: string | null;
}

// Tiny glob-to-regex. ** matches across separators; * matches a single
// path segment; ? matches one char. Case-insensitive - most users
// won't think about Bar.PDF vs bar.pdf, and false negatives are
// surprising.
function globToRegex(glob: string): RegExp {
  const escaped = glob.replace(/[.+^$()|[\]\\]/g, "\\$&");
  const pattern = escaped
    .replace(/\*\*/g, "\x00")
    .replace(/\*/g, "[^/]*")
    .replace(/\x00/g, ".*")
    .replace(/\?/g, "[^/]");
  return new RegExp("^" + pattern + "$", "i");
}

function pathMatches(glob: string | null, path: string, name: string): boolean {
  if (!glob) return true;
  const re = globToRegex(glob);
  return re.test(path) || re.test(name);
}

export async function fireFileUploadedTriggers(opts: FireOpts): Promise<void> {
  let subs: MatchedSub[];
  try {
    const r = await query<MatchedSub>(
      `SELECT id, workflow_id, trigger_node_id, path_glob
       FROM workflow_file_subscriptions
       WHERE enabled = true`,
    );
    subs = r.rows;
  } catch (err) {
    logEvent("error", "workflow-file", `Lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  if (subs.length === 0) return;

  const matched = subs.filter((s) => pathMatches(s.path_glob, opts.storagePath, opts.originalFilename));
  if (matched.length === 0) return;

  const payload = {
    file_id: opts.fileId,
    original_filename: opts.originalFilename,
    stored_filename: opts.storedFilename,
    storage_path: opts.storagePath,
    mime_type: opts.mimeType,
    size_bytes: opts.sizeBytes,
    scope: opts.scope,
    conversation_id: opts.conversationId,
    project_id: opts.projectId,
    received_at: new Date().toISOString(),
  };

  for (const sub of matched) {
    executeWorkflow(sub.workflow_id, { ...payload, trigger_node_id: sub.trigger_node_id }, "file_uploaded")
      .then(async (res) => {
        await query(
          `UPDATE workflow_file_subscriptions SET hit_count = hit_count + 1, last_hit_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [sub.id],
        ).catch(() => undefined);
        logEvent("info", "workflow-file", `Fired workflow ${sub.workflow_id}`, {
          metadata: { run_id: res.runId, status: res.status, sub_id: sub.id },
        });
      })
      .catch((err) => {
        logEvent("error", "workflow-file", `Workflow ${sub.workflow_id} failed: ${err instanceof Error ? err.message : String(err)}`, {
          metadata: { sub_id: sub.id },
        });
      });
  }
}
