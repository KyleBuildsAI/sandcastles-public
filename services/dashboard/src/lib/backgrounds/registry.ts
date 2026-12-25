import type { BackgroundEngine, EngineParams, ParamSpec } from "./types";

// The engine catalog. Each engine self-describes its params; the manager, the
// Settings controls, and the AI generate-background validator all read from
// this single source. Engines are registered in ./engines/index.ts.
import { ENGINE_LIST } from "./engines";

export const ENGINES: BackgroundEngine[] = ENGINE_LIST;

const BY_KEY = new Map(ENGINES.map((e) => [e.key, e]));

export function getEngine(key: string): BackgroundEngine | null {
  return BY_KEY.get(key) ?? null;
}

export function engineKeys(): string[] {
  return ENGINES.map((e) => e.key);
}

/** Clamp/normalize a params object against an engine's schema: drop unknown
 *  keys, clamp numbers to range, snap enums to allowed values, fill defaults.
 *  Shared by the AI validator and the UI so prompt output can never be unsafe. */
export function coerceParams(schema: ParamSpec[], input: unknown): EngineParams {
  const src = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const out: EngineParams = {};
  for (const spec of schema) {
    const raw = src[spec.name];
    if (spec.type === "number") {
      let n = typeof raw === "number" ? raw : typeof raw === "string" ? parseFloat(raw) : NaN;
      if (!Number.isFinite(n)) n = spec.default as number;
      const min = spec.min ?? -Infinity;
      const max = spec.max ?? Infinity;
      out[spec.name] = Math.min(max, Math.max(min, n));
    } else {
      const opts = spec.options ?? [];
      out[spec.name] = typeof raw === "string" && opts.includes(raw) ? raw : (spec.default as string);
    }
  }
  return out;
}

export function defaultParams(engine: BackgroundEngine): EngineParams {
  const out: EngineParams = {};
  for (const spec of engine.paramSchema) out[spec.name] = spec.default;
  return out;
}
