/**
 * Project folders - one folder per project, on disk.
 *
 * Shared by the projects route and the apps route. The rule is that anything
 * that is "a thing you build" owns a project folder: it keeps an app's files,
 * data and output in its own directory instead of scattered through the shared
 * workspace, which is what lets an app be lifted out and run on its own.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

// Mounted from the host at ./projects:/app/projects
export const PROJECTS_DIR = process.env.PROJECTS_DIR ?? "/app/projects";

/** Create (idempotently) a project folder with the standard layout. */
export async function ensureProjectFolder(slug: string): Promise<string> {
  const folderPath = join(PROJECTS_DIR, slug);
  await mkdir(folderPath, { recursive: true });
  await Promise.all([
    mkdir(join(folderPath, "docs"), { recursive: true }),
    mkdir(join(folderPath, "src"), { recursive: true }),
    mkdir(join(folderPath, "data"), { recursive: true }),
    mkdir(join(folderPath, "output"), { recursive: true }),
  ]);
  return folderPath;
}

/** Slug that satisfies the projects SLUG_REGEX: 2-40 chars, lowercase
 *  alphanumeric + hyphens, starting with a letter. */
export function slugifyForProject(name: string, fallback = "app"): string {
  let s = (name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (!/^[a-z]/.test(s)) s = `${fallback}-${s}`.slice(0, 40);
  s = s.replace(/-+$/g, "");
  if (s.length < 2) s = fallback;
  return s;
}
