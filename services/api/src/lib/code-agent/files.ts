/**
 * Workspace file service for the Code category's explorer panel: recursive
 * tree listing, file read with binary detection, UI-initiated save and
 * delete (both checkpointed so they are rewindable), and upload placement.
 * Every path is resolved through the same traversal guard the agent uses.
 */
import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export interface TreeNode {
  name: string;
  path: string; // relative to the session dir
  type: "file" | "dir";
  size?: number;
  children?: TreeNode[];
}

const SKIP_DIRS = new Set(["node_modules", ".git", "__pycache__", ".venv", "dist", ".next"]);
const MAX_TREE_ENTRIES = 800;
const MAX_TREE_DEPTH = 8;
const FILE_VIEW_CAP = 256 * 1024; // chars served to the viewer
const BINARY_SNIFF_BYTES = 8192;

/** Resolve a caller-supplied relative path inside root, rejecting traversal. */
export function resolveInside(root: string, relPath: string): string {
  const abs = resolve(root, relPath ?? ".");
  if (abs !== root && !abs.startsWith(root + "/")) {
    throw new Error("path must stay inside the session workspace");
  }
  return abs;
}

/** Recursive listing, directories first, capped so giant workspaces stay cheap. */
export async function buildTree(root: string): Promise<{ tree: TreeNode[]; truncated: boolean }> {
  let entries = 0;
  let truncated = false;

  async function walk(dirAbs: string, dirRel: string, depth: number): Promise<TreeNode[]> {
    if (depth > MAX_TREE_DEPTH || entries >= MAX_TREE_ENTRIES) { truncated = true; return []; }
    const items = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
    const dirs = items.filter((i) => i.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
    const files = items.filter((i) => i.isFile()).sort((a, b) => a.name.localeCompare(b.name));
    const nodes: TreeNode[] = [];

    for (const dir of dirs) {
      if (entries >= MAX_TREE_ENTRIES) { truncated = true; break; }
      const rel = dirRel ? `${dirRel}/${dir.name}` : dir.name;
      entries++;
      if (SKIP_DIRS.has(dir.name)) {
        nodes.push({ name: dir.name, path: rel, type: "dir", children: [] });
        continue;
      }
      nodes.push({ name: dir.name, path: rel, type: "dir", children: await walk(join(dirAbs, dir.name), rel, depth + 1) });
    }
    for (const file of files) {
      if (entries >= MAX_TREE_ENTRIES) { truncated = true; break; }
      const rel = dirRel ? `${dirRel}/${file.name}` : file.name;
      entries++;
      const size = (await stat(join(dirAbs, file.name)).catch(() => null))?.size ?? 0;
      nodes.push({ name: file.name, path: rel, type: "file", size });
    }
    return nodes;
  }

  const tree = await walk(root, "", 0);
  return { tree, truncated };
}

export interface FileView {
  path: string;
  size: number;
  binary: boolean;
  truncated: boolean;
  content: string; // empty when binary
}

/** Read a file for the viewer; null-byte sniff decides binary. */
export async function readFileView(root: string, relPath: string): Promise<FileView> {
  const abs = resolveInside(root, relPath);
  const info = await stat(abs);
  if (!info.isFile()) throw new Error("not a file");
  const buf = await readFile(abs);
  const sniff = buf.subarray(0, BINARY_SNIFF_BYTES);
  const binary = sniff.includes(0);
  if (binary) return { path: relPath, size: info.size, binary: true, truncated: false, content: "" };
  const text = buf.toString("utf-8");
  return {
    path: relPath,
    size: info.size,
    binary: false,
    truncated: text.length > FILE_VIEW_CAP,
    content: text.slice(0, FILE_VIEW_CAP),
  };
}

/** Save UI-edited content; returns the previous content for checkpointing. */
export async function saveFile(root: string, relPath: string, content: string): Promise<{ previous: string | null }> {
  const abs = resolveInside(root, relPath);
  let previous: string | null = null;
  try { previous = await readFile(abs, "utf-8"); } catch { /* new file */ }
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content, "utf-8");
  return { previous };
}

/** Delete a file; returns its content so the caller can checkpoint the removal. */
export async function deleteFile(root: string, relPath: string): Promise<{ previous: string | null }> {
  const abs = resolveInside(root, relPath);
  const info = await stat(abs);
  if (!info.isFile()) throw new Error("only files can be deleted here");
  let previous: string | null = null;
  try { previous = await readFile(abs, "utf-8"); } catch { /* binary or unreadable; still deletable */ }
  await unlink(abs);
  return { previous };
}

/** Place an uploaded buffer at relPath (parents created). */
export async function placeUpload(root: string, relPath: string, data: Buffer): Promise<void> {
  const abs = resolveInside(root, relPath);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, data);
}

/** Strip anything path-like out of an uploaded filename. */
export function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "upload";
  const clean = base.replace(/[^\w.\-() ]+/g, "_").trim();
  return clean || "upload";
}
