/**
 * External read-only skill directories - Hermes Chapter 26.5, Prompt 6 of 7.
 *
 * Provides:
 *   - getConfiguredExternalDirs() - env-driven list of resolved paths.
 *   - safelyResolveExternalDir() - realpath + deny-list guard.
 *   - scanSkillsDir() - walks one directory, auto-detecting flat YAML
 *                       and per-directory (SKILL.md / SKILL.yaml) layouts,
 *                       returning parsed entries.
 *   - lastScanTimestamp + helpers - for the session-boundary auto-refresh.
 *
 * Read-only contract: nothing in this module ever writes to disk under an
 * external directory. The agent, AutoSkill, KAIROS, and the migration
 * script are all forbidden from mutating external skills (enforced at the
 * route layer; see routes/skills.ts).
 *
 * Path-safety is the same kind as skill_resource (Prompt 4): realpath
 * resolution, deny-list of system directories, per-file containment check
 * after resolution.
 */

import { realpath, readdir, readFile, stat, lstat } from "node:fs/promises";
import { join, basename, sep, resolve, dirname } from "node:path";
import { createHash } from "node:crypto";
import { logEvent } from "../observability/logger.js";

// ─── Config ──────────────────────────────────────────────────────────────────

const REFRESH_INTERVAL_SECONDS_DEFAULT = 600;

export function getRefreshIntervalSeconds(): number {
  const env = process.env.SKILLS_REFRESH_INTERVAL_SECONDS;
  if (!env) return REFRESH_INTERVAL_SECONDS_DEFAULT;
  const n = parseInt(env, 10);
  return Number.isFinite(n) && n >= 0 ? n : REFRESH_INTERVAL_SECONDS_DEFAULT;
}

/** Comma-separated list of absolute external dir paths. Defaults to none. */
function rawExternalDirs(): string[] {
  const raw = process.env.SKILLS_EXTERNAL_DIRECTORIES ?? "";
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

// Deny-list (post-realpath equality match). User-config entries that resolve
// to any of these are rejected and never scanned. Subdirectories under a
// system path are fine - we only deny the system path ITSELF (e.g. /home is
// denied; /home/alex/skills is allowed).
const DENY_LIST = new Set([
  "/", "/etc", "/root", "/home", "/proc", "/sys", "/dev", "/var", "/usr",
  "/boot", "/lib", "/lib64", "/sbin", "/bin", "/run",
]);

export async function safelyResolveExternalDir(rawPath: string): Promise<string | null> {
  let resolved: string;
  try {
    resolved = await realpath(rawPath);
  } catch (err) {
    logEvent("warn", "skills", "external_skill_dir_rejected", {
      metadata: { event: "external_skill_dir_rejected", path: rawPath, reason: `realpath failed: ${err instanceof Error ? err.message : err}` },
    });
    return null;
  }
  if (DENY_LIST.has(resolved)) {
    logEvent("warn", "skills", "external_skill_dir_rejected", {
      metadata: { event: "external_skill_dir_rejected", path: rawPath, resolved, reason: "deny-listed system path" },
    });
    return null;
  }
  // Reject the user's home directory itself (subdirs are fine).
  const home = process.env.HOME;
  if (home && resolved === home) {
    logEvent("warn", "skills", "external_skill_dir_rejected", {
      metadata: { event: "external_skill_dir_rejected", path: rawPath, resolved, reason: "user home root" },
    });
    return null;
  }
  // Reject anything inside a .git directory anywhere up the tree.
  if (resolved.split(sep).includes(".git")) {
    logEvent("warn", "skills", "external_skill_dir_rejected", {
      metadata: { event: "external_skill_dir_rejected", path: rawPath, resolved, reason: ".git ancestor" },
    });
    return null;
  }
  // Confirm it's actually a directory.
  let s;
  try { s = await stat(resolved); } catch { return null; }
  if (!s.isDirectory()) {
    logEvent("warn", "skills", "external_skill_dir_rejected", {
      metadata: { event: "external_skill_dir_rejected", path: rawPath, resolved, reason: "not a directory" },
    });
    return null;
  }
  return resolved;
}

export interface ExternalDirConfig {
  raw_path: string;
  resolved_path: string;
}

export async function getConfiguredExternalDirs(): Promise<ExternalDirConfig[]> {
  const out: ExternalDirConfig[] = [];
  for (const p of rawExternalDirs()) {
    const resolved = await safelyResolveExternalDir(p);
    if (resolved) out.push({ raw_path: p, resolved_path: resolved });
  }
  return out;
}

// ─── Layout-aware directory scan ─────────────────────────────────────────────

export interface ScannedSkillFile {
  /** Slug derived from filename or parent-directory name. */
  slug: string;
  /** Absolute, resolved path of the SKILL file (post-realpath). */
  source_path: string;
  /** Raw bytes of the file. Caller parses + validates. */
  content: string;
  /** Whether this file came from an external directory. */
  is_external: boolean;
}

/**
 * Parse `<frontmatter>\n---\n<body>` style SKILL.md content into a single
 * doc object that the existing v1 validator (parseLegacyOrV1) understands.
 * Returns null if the file is not a SKILL.md (no frontmatter delimiter).
 */
export function parseFrontmatter(content: string): string | null {
  const head = content.startsWith("﻿") ? content.slice(1) : content;
  const m = head.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!m) return null;
  const fm = m[1];
  const body = m[2];
  // Re-emit a single YAML document with `instructions: |` set to the body.
  // The body is appended as a literal block scalar so the existing js-yaml
  // load path materializes it as a string.
  // Indent the body by two spaces (literal block).
  const indented = body.split("\n").map((l) => `  ${l}`).join("\n");
  return `${fm}\ninstructions: |\n${indented}\n`;
}

/**
 * Walks a single directory and yields every SKILL file found, regardless of
 * layout. Layouts handled:
 *   - flat:           <dir>/<slug>.yaml    (canonical SandCastles)
 *   - flat:           <dir>/<slug>.yml
 *   - per-directory:  <dir>/<slug>/SKILL.md
 *   - per-directory:  <dir>/<slug>/SKILL.yaml
 *   - per-directory:  <dir>/<slug>/SKILL.yml
 *
 * Mixed layouts within one directory are allowed.
 *
 * Path safety: every file's realpath is verified to still live under
 * `rootResolved + sep` (or === rootResolved when the file IS the root,
 * which can't actually happen for files but the check is uniform). A
 * file whose resolved path escapes the root is skipped with a logged
 * event.
 */
export async function scanSkillsDir(rootResolved: string, isExternal: boolean): Promise<ScannedSkillFile[]> {
  const out: ScannedSkillFile[] = [];

  const containingPrefix = rootResolved + sep;
  async function inside(p: string): Promise<boolean> {
    try {
      const real = await realpath(p);
      return real === rootResolved || real.startsWith(containingPrefix);
    } catch { return false; }
  }

  let entries;
  try { entries = await readdir(rootResolved, { withFileTypes: true }); }
  catch { return out; }

  for (const entry of entries) {
    const full = join(rootResolved, entry.name);

    // Layout: flat YAML at top level.
    if (entry.isFile() && /\.(ya?ml)$/.test(entry.name)) {
      if (!(await inside(full))) {
        logEvent("warn", "skills", "external_skill_file_rejected", { metadata: { event: "external_skill_file_rejected", path: full, reason: "escapes external root" } });
        continue;
      }
      try {
        const real = await realpath(full);
        const content = await readFile(real, "utf-8");
        const slug = entry.name.replace(/\.(ya?ml)$/, "");
        out.push({ slug, source_path: real, content, is_external: isExternal });
      } catch (err) {
        logEvent("warn", "skills", "external_skill_file_unreadable", { metadata: { path: full, error: err instanceof Error ? err.message : String(err) } });
      }
      continue;
    }

    // Layout: per-directory.
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      // Resolve the entry. If a directory, look for SKILL.* inside.
      let entryReal: string;
      try { entryReal = await realpath(full); } catch { continue; }
      if (!(entryReal === rootResolved || entryReal.startsWith(containingPrefix))) {
        // Symlink escape - reject.
        logEvent("warn", "skills", "external_skill_file_rejected", { metadata: { event: "external_skill_file_rejected", path: full, resolved: entryReal, reason: "symlink escapes external root" } });
        continue;
      }
      let st;
      try { st = await stat(entryReal); } catch { continue; }
      if (!st.isDirectory()) continue;

      const skillPrefix = entryReal + sep;
      for (const candidate of ["SKILL.md", "SKILL.yaml", "SKILL.yml"]) {
        const filePath = join(entryReal, candidate);
        try {
          const lst = await lstat(filePath);
          if (!lst.isFile() && !lst.isSymbolicLink()) continue;
        } catch { continue; }
        // Per-skill containment check. The SKILL file's realpath must
        // live inside ITS OWN skill subdirectory - not merely inside the
        // external root. A symlink that re-targets another sibling skill
        // dir would let a poisoned skill shadow legitimate content.
        let real;
        try { real = await realpath(filePath); } catch { continue; }
        if (!real.startsWith(skillPrefix)) {
          logEvent("warn", "skills", "external_skill_file_rejected", { metadata: { event: "external_skill_file_rejected", path: filePath, resolved: real, reason: "SKILL file escapes its skill root" } });
          continue;
        }
        try {
          const raw = await readFile(real, "utf-8");
          const content = candidate === "SKILL.md" ? (parseFrontmatter(raw) ?? raw) : raw;
          out.push({ slug: entry.name, source_path: real, content, is_external: isExternal });
          break; // one SKILL.* per directory
        } catch (err) {
          logEvent("warn", "skills", "external_skill_file_unreadable", { metadata: { path: filePath, error: err instanceof Error ? err.message : String(err) } });
        }
      }
    }
  }
  return out;
}

// ─── Last-scan timestamp (in-process) ────────────────────────────────────────

let lastScanAt: number = 0;

export function getLastScanAt(): number { return lastScanAt; }
export function markScanCompleted(): void { lastScanAt = Date.now(); }
export function _resetLastScanForTests(): void { lastScanAt = 0; }

/** True when the elapsed time since the last successful scan exceeds the
 *  configured interval. Always true on first call (lastScanAt = 0). */
export function isScanStale(): boolean {
  const intervalMs = getRefreshIntervalSeconds() * 1000;
  return Date.now() - lastScanAt > intervalMs;
}

// ─── Misc ────────────────────────────────────────────────────────────────────

export function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

// Re-export Node helpers used by tests.
export { realpath, dirname, resolve };
