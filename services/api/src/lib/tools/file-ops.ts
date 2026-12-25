import { readFile, writeFile, mkdir, readdir, lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, relative } from "node:path";

const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";
const MAX_READ_BYTES = 100 * 1024;
let workspaceRootPromise: Promise<string> | null = null;

function isWithinWorkspace(workspaceRoot: string, targetPath: string): boolean {
  const rel = relative(workspaceRoot, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function resolveWorkspacePath(workspaceRoot: string, inputPath: string): string {
  const resolved = resolve(workspaceRoot, inputPath);
  if (!isWithinWorkspace(workspaceRoot, resolved)) {
    throw new Error("Path traversal rejected: path must stay within workspace");
  }
  return resolved;
}

async function getWorkspaceRoot(): Promise<string> {
  workspaceRootPromise ??= realpath(WORKSPACE_DIR);
  return workspaceRootPromise;
}

/**
 * Per-call resolution base. Agent runs and Work sessions pass their own
 * folder (context.workspaceDir) so relative paths land IN that folder
 * instead of piling up at the workspace root - previously every run's
 * "hello.md" went to /workspace no matter what dir the run was given.
 *
 * Discipline preserved: the base itself must be inside a sanctioned root
 * (the workspace mount or the projects dir), and every resolved path must
 * stay inside the base. Anything else falls back to the global root, which
 * is exactly the old behavior.
 */
const PROJECTS_DIR = process.env.PROJECTS_DIR ?? "/app/projects";
async function resolveBase(baseDir?: string): Promise<string> {
  if (!baseDir) return getWorkspaceRoot();
  try {
    await mkdir(baseDir, { recursive: true });
    const real = await realpath(baseDir);
    for (const root of [WORKSPACE_DIR, PROJECTS_DIR]) {
      const realRoot = await realpath(root).catch(() => null);
      if (realRoot && isWithinWorkspace(realRoot, real)) return real;
    }
  } catch { /* unusable base - fall back to the global root */ }
  return getWorkspaceRoot();
}

async function resolveExistingSafePath(inputPath: string, baseDir?: string): Promise<string> {
  const workspaceRoot = await resolveBase(baseDir);
  const resolved = resolveWorkspacePath(workspaceRoot, inputPath);
  const realTarget = await realpath(resolved);
  if (!isWithinWorkspace(workspaceRoot, realTarget)) {
    throw new Error("Path traversal rejected: resolved path outside workspace");
  }
  return realTarget;
}

async function resolveWritableSafePath(inputPath: string, baseDir?: string): Promise<string> {
  const workspaceRoot = await resolveBase(baseDir);
  const resolved = resolveWorkspacePath(workspaceRoot, inputPath);
  const parentDir = dirname(resolved);
  await mkdir(parentDir, { recursive: true });

  const realParent = await realpath(parentDir);
  if (!isWithinWorkspace(workspaceRoot, realParent)) {
    throw new Error("Path traversal rejected: parent path outside workspace");
  }

  try {
    const targetStats = await lstat(resolved);
    if (targetStats.isSymbolicLink()) {
      throw new Error("Refusing to write through a symbolic link");
    }
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
  }

  return resolved;
}

interface FileReadInput {
  path: string;
  maxBytes?: number;
}

interface FileWriteInput {
  path: string;
  content: string;
}

interface FileListInput {
  path?: string;
}

interface FileEntry {
  name: string;
  type: "file" | "directory";
  size: number;
}

export async function fileRead(input: FileReadInput, baseDir?: string): Promise<{ success: boolean; result: string; error?: string }> {
  try {
    const safePath = await resolveExistingSafePath(input.path, baseDir);
    const maxBytes = input.maxBytes ?? MAX_READ_BYTES;
    const content = await readFile(safePath, "utf-8");
    const truncated = content.length > maxBytes
      ? content.substring(0, maxBytes) + "\n...[truncated]"
      : content;
    return { success: true, result: truncated };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, result: "", error: msg };
  }
}

export async function fileWrite(input: FileWriteInput, baseDir?: string): Promise<{ success: boolean; result: string; error?: string }> {
  try {
    const safePath = await resolveWritableSafePath(input.path, baseDir);
    await writeFile(safePath, input.content, "utf-8");
    const bytes = Buffer.byteLength(input.content, "utf-8");
    return { success: true, result: `File written: ${input.path} (${bytes} bytes)` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, result: "", error: msg };
  }
}

export async function fileList(input: FileListInput, baseDir?: string): Promise<{ success: boolean; result: string; error?: string }> {
  try {
    const safePath = input.path ? await resolveExistingSafePath(input.path, baseDir) : await resolveBase(baseDir);
    const entries = await readdir(safePath, { withFileTypes: true });
    const results: FileEntry[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".sandbox")) continue;
      const entryPath = join(safePath, entry.name);
      const stats = await lstat(entryPath);
      results.push({
        name: entry.name,
        type: entry.isDirectory() ? "directory" : "file",
        size: stats.size,
      });
    }
    const formatted = results
      .map((e) => `${e.type === "directory" ? "d" : "-"} ${e.size.toString().padStart(8)} ${e.name}`)
      .join("\n");
    return { success: true, result: formatted || "(empty directory)" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, result: "", error: msg };
  }
}
