/**
 * Central YAML config loader (Prompt 8 - cross-cutting refactor).
 *
 * Reads config/sandcastles.yaml at startup and hydrates env vars from it
 * - but ONLY when the env var isn't already set. Env vars always win on
 * conflict, preserving every operator workflow (docker-compose, CI,
 * ad-hoc) that injects env. The YAML file is a defaults source.
 *
 * Mapping is deterministic and obvious: `recall.gemini_enabled` ↔
 * `RECALL_GEMINI_ENABLED`. Dots become underscores; the whole thing
 * uppercases. Arrays of scalars join with comma (matching the
 * `SKILLS_EXTERNAL_DIRECTORIES` convention from Prompt 6). Booleans
 * serialize as "true" / "false". Numbers stringify.
 *
 * Out of scope (per Prompt 8 hard rules): typed config objects, schema
 * validation, hot reload, env-overlay files, signal-driven reload.
 */

import { readFileSync, existsSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import yaml from "js-yaml";

export interface ConfigLoadResult {
  loaded: boolean;
  source_path: string | null;
  hydrated_keys: number;
  skipped_keys: number;
  errors: string[];
}

const DEFAULT_CONFIG_FILENAME = "sandcastles.yaml";

/** Inside-build-tree containment guard: the resolved YAML path must live
 *  under the project's repo root or container bind path. Refuses
 *  /etc/sandcastles.yaml and similar absolute paths outside both. Tests
 *  may pass `additionalAllowedRoots` to authorize a tmpdir fixture. */
function isPathSafe(resolvedPath: string, additionalAllowedRoots: string[] = []): boolean {
  const allowedRoots = [
    process.cwd(),
    "/app",
    "/opt/sandcastles",
    ...additionalAllowedRoots,
  ];
  return allowedRoots.some((root) => {
    try {
      const r = realpathSync(root);
      return resolvedPath === r || resolvedPath.startsWith(r + sep);
    } catch { return false; }
  });
}

function envNameFor(pathParts: string[]): string {
  return pathParts.map((p) => p.toUpperCase().replace(/[^A-Z0-9]/g, "_")).join("_");
}

function serializeForEnv(value: unknown): string | null {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value.every((v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")) {
      return value.map((v) => String(v)).join(",");
    }
    return null;
  }
  return null;
}

export function loadConfig(opts?: { configPath?: string; additionalAllowedRoots?: string[] }): ConfigLoadResult {
  const configPath = opts?.configPath
    ?? process.env.SANDCASTLES_CONFIG_PATH
    ?? join(process.cwd(), "config", DEFAULT_CONFIG_FILENAME);

  if (!existsSync(configPath)) {
    return { loaded: false, source_path: null, hydrated_keys: 0, skipped_keys: 0, errors: [] };
  }

  let resolvedPath: string;
  try { resolvedPath = realpathSync(configPath); }
  catch (err) {
    return { loaded: false, source_path: configPath, hydrated_keys: 0, skipped_keys: 0,
             errors: [`realpath failed: ${err instanceof Error ? err.message : String(err)}`] };
  }

  if (!isPathSafe(resolvedPath, opts?.additionalAllowedRoots ?? [])) {
    return { loaded: false, source_path: resolvedPath, hydrated_keys: 0, skipped_keys: 0,
             errors: [`config path '${resolvedPath}' is outside the allowed roots`] };
  }

  let raw: string;
  try { raw = readFileSync(resolvedPath, "utf-8"); }
  catch (err) {
    return { loaded: false, source_path: resolvedPath, hydrated_keys: 0, skipped_keys: 0,
             errors: [`read failed: ${err instanceof Error ? err.message : String(err)}`] };
  }

  let parsed: unknown;
  try { parsed = yaml.load(raw); }
  catch (err) {
    return { loaded: false, source_path: resolvedPath, hydrated_keys: 0, skipped_keys: 0,
             errors: [`yaml parse failed: ${err instanceof Error ? err.message : String(err)}`] };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { loaded: false, source_path: resolvedPath, hydrated_keys: 0, skipped_keys: 0,
             errors: ["YAML root must be an object"] };
  }

  let hydrated = 0;
  let skipped = 0;
  const errors: string[] = [];

  function flatten(obj: Record<string, unknown>, prefix: string[] = []): void {
    for (const [key, value] of Object.entries(obj)) {
      const path = [...prefix, key];
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        flatten(value as Record<string, unknown>, path);
        continue;
      }
      const envName = envNameFor(path);
      const envValue = serializeForEnv(value);
      if (envValue === null) {
        errors.push(`Cannot serialize ${envName} (unsupported type: ${typeof value}${Array.isArray(value) ? "[]" : ""})`);
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(process.env, envName) && process.env[envName] !== undefined) {
        skipped++;
        continue;
      }
      process.env[envName] = envValue;
      hydrated++;
    }
  }

  flatten(parsed as Record<string, unknown>);
  return { loaded: true, source_path: resolvedPath, hydrated_keys: hydrated, skipped_keys: skipped, errors };
}

// Test-only helper. Not part of the documented contract.
export const _internal = { envNameFor, serializeForEnv, isPathSafe, resolve };
