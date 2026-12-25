/**
 * Per-run sandbox directory management (Prompt B.1).
 *
 * Every workflow run gets a dedicated directory at
 * `<workspaceRoot>/<runId>/`. Created right after the run row INSERTs
 * in executeWorkflow; cleaned up at the single terminal-state hook in
 * walkAndFinalize (else branch - succeeded/failed). Paused runs keep
 * their sandbox until they resume and reach a terminal state.
 *
 * Default workspace root: `<WORKSPACE_DIR>/workflow-runs` where
 * WORKSPACE_DIR is the existing convention (defaults to `/workspace`).
 * Override via WORKFLOW_WORKSPACE_ROOT.
 *
 * Container-local docker volume (not the NAS bind), durable across
 * container restarts (important for a paused run's sandbox surviving
 * a deploy), no NAS pressure, no UID issues since the API container
 * runs as root and writes are local.
 *
 * Path-safety for the file node is in case "file" - this module only
 * handles lifecycle. See file-ops.ts (realpath-based) for the pattern
 * mirrored at the file-node call site.
 *
 * TODO(brain): orphaned-sandbox sweep for paused runs >N days old.
 *   Paused checkpoints with no resumption (manual abandonment, or
 *   timeoutSeconds far in the future) hold their sandbox indefinitely.
 *   A KAIROS-tick sweep that prunes `<root>/<runId>` where the run is
 *   still 'paused' and `paused_at < NOW() - INTERVAL '30 days'` is
 *   out of scope for B.1 but worth tracking.
 *
 * TODO(brain): UID alignment when Sandbox-as-node lands (Prompt C).
 *   When untrusted-code execution runs in a subprocess container with
 *   its own UID, the per-run sandbox dir will likely be mounted in.
 *   Files we create here as root may need ownership/perm fixups so
 *   the subprocess UID can read them.
 */
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { logEvent } from "../observability/logger.js";

const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";
const WORKFLOW_WORKSPACE_ROOT = process.env.WORKFLOW_WORKSPACE_ROOT
  ?? join(WORKSPACE_DIR, "workflow-runs");

/** Pure path helper - no filesystem touch. Used by case "file" to
 *  resolve user-supplied paths against the run's sandbox root. */
export function getRunSandboxPath(runId: string): string {
  return join(WORKFLOW_WORKSPACE_ROOT, runId);
}

/** Create the per-run sandbox directory. Idempotent via recursive:true,
 *  so re-calls (e.g. an unusual code path that double-invokes) are
 *  harmless. The workflow_runs row's primary key (runId) guarantees
 *  the directory name is collision-free. */
export async function createRunSandbox(runId: string): Promise<string> {
  const sandboxPath = getRunSandboxPath(runId);
  await mkdir(sandboxPath, { recursive: true });
  return sandboxPath;
}

/** Remove the per-run sandbox. Awaited at the terminal-state hook for
 *  determinism (post-success verification can assert absence without
 *  polling). Errors are logged warn and swallowed - cleanup failure
 *  must not affect run status. A leaked sandbox dir is a resource
 *  drip, not a correctness issue; the orphaned-sandbox sweep (TODO
 *  above) is the long-term cleanup. */
export async function cleanupRunSandbox(runId: string): Promise<void> {
  const sandboxPath = getRunSandboxPath(runId);
  try {
    await rm(sandboxPath, { recursive: true, force: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await logEvent("warn", "workflow-sandbox", "cleanup failed", {
      metadata: { runId, sandboxPath, error: msg },
    });
  }
}

/** Exposed for tests: workspace root resolution rule. */
export function getWorkspaceRoot(): string {
  return WORKFLOW_WORKSPACE_ROOT;
}
