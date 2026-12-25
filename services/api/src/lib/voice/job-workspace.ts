import { mkdir, readdir, realpath, lstat, chown, chmod } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { resolve, relative, join, isAbsolute } from "node:path";
import { config } from "../config/env.js";
import { PROJECTS_DIR } from "../project-folders.js";

export function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

export function excludedJobFile(name: string): boolean {
  return [".git", "node_modules", ".codex", ".claude", ".ssh", ".aws", ".config", "dist", ".next"].includes(name)
    || name === ".env" || (name.startsWith(".env.") && name !== ".env.example")
    || /^(?:credentials|auth)\.json$/i.test(name)
    || /\.(?:pem|key|p12|pfx)$/i.test(name);
}

/** Snapshot the current project files, including uncommitted work, without
 * sharing its git metadata, ignored credentials or any symlink destinations.
 * Jobs never write back to the source project or deploy from their snapshot. */
export async function snapshotJobWorkspace(id: string, folder: string, resumeFromId?:string|null): Promise<string> {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid job identifier");
  const jobsRoot = join(config.WORKSPACE_DIR, "voice-jobs");
  if(resumeFromId&&!/^[a-f0-9-]{36}$/.test(resumeFromId))throw new Error("Invalid continuation identifier");
  const root = await realpath(resumeFromId?jobsRoot:PROJECTS_DIR);
  const source = await realpath(resumeFromId?join(jobsRoot,resumeFromId):folder);
  if (!within(root, source) || source === root || (resumeFromId&&source!==join(root,resumeFromId))) throw new Error("Project folder must be inside the projects directory or its exact saved job workspace");
  await mkdir(jobsRoot, { recursive: true, mode: 0o700 });
  if (!within(await realpath(config.WORKSPACE_DIR), await realpath(jobsRoot)))
    throw new Error("Job directory escapes the workspace");
  const dest = join(jobsRoot, id);
  await mkdir(dest, { mode: 0o700 }); // EEXIST fails closed; a job is never replayed.
  let count = 0;
  let bytes = 0;
  async function copy(from: string, to: string): Promise<void> {
    for (const item of await readdir(from, { withFileTypes: true })) {
      if (excludedJobFile(item.name)) continue;
      const src = join(from, item.name), target = join(to, item.name);
      const stat = await lstat(src);
      if (stat.isSymbolicLink()) throw new Error("Project contains a symlink; review it before running a voice job");
      if (++count > 5000) throw new Error("Project snapshot exceeds 5000 entries");
      if (stat.isDirectory()) {
        await mkdir(target, { mode: 0o700 });
        await copy(src, target);
      } else if (stat.isFile()) {
        bytes += stat.size;
        if (bytes > 50 * 1024 * 1024) throw new Error("Project snapshot exceeds 50 MiB");
        // Streaming avoids cross-owner copy_file_range failures on some ZFS/bind-mounted storage.
        await pipeline(createReadStream(src), createWriteStream(target, { flags: "wx", mode: 0o600 }));
        await chmod(target, stat.mode & 0o100 ? 0o700 : 0o600);
      } else throw new Error("Unsupported project file type");
      await chown(target, 1000, 1000);
    }
  }
  await copy(source, dest);
  await chown(dest, 1000, 1000);
  return dest;
}
