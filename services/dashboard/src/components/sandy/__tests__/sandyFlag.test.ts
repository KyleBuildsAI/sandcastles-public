/**
 * Unit tests for the Sandy feature flag (Piece 1 - ships dark).
 *
 * `sandyFlag.ts` exports a single module-level constant:
 *
 *     export const SANDY_ENABLED = import.meta.env.VITE_SANDY_ENABLED === "true"
 *
 * Pure logic, no React / no I/O - but the value is computed *once* when the
 * module is first evaluated, by reading `import.meta.env.VITE_SANDY_ENABLED`
 * and strict-equality-comparing it to the string "true". To exercise both
 * sides of that comparison we stub the Vite env var with `vi.stubEnv`, reset
 * the module registry with `vi.resetModules`, and re-import the module so its
 * top-level expression is re-evaluated against the freshly stubbed env.
 *
 * The branches under test (one boolean expression, both outcomes):
 *   - "true"  → SANDY_ENABLED === true   (flag on; overlay renders)
 *   - absent / any other string → false  (ships dark by default)
 *
 * Vitest, jsdom environment (per vitest.config.ts). The file is `.test.ts`
 * (no JSX). Imports use the project's extensionless style ("../sandyFlag").
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

// Helper: stub VITE_SANDY_ENABLED to `value` (or leave it unset when
// `value === undefined`), drop the module cache, then re-import sandyFlag so
// the top-level `SANDY_ENABLED` constant is recomputed under that env.
async function loadFlag(value: string | undefined): Promise<boolean> {
  if (value === undefined) {
    // Ensure the var is genuinely absent for the "default → false" path.
    vi.stubEnv("VITE_SANDY_ENABLED", undefined as unknown as string)
  } else {
    vi.stubEnv("VITE_SANDY_ENABLED", value)
  }
  vi.resetModules()
  const mod = await import("../sandyFlag")
  return mod.SANDY_ENABLED
}

beforeEach(() => {
  vi.resetModules()
})

afterEach(() => {
  // Remove env stubs and restore the original import.meta.env between tests.
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe("SANDY_ENABLED - flag enabled branch", () => {
  it('is true when VITE_SANDY_ENABLED is exactly "true"', async () => {
    const enabled = await loadFlag("true")
    expect(enabled).toBe(true)
    expect(typeof enabled).toBe("boolean")
  })
})

describe("SANDY_ENABLED - flag disabled branch (ships dark)", () => {
  it("is false when VITE_SANDY_ENABLED is unset (default)", async () => {
    const enabled = await loadFlag(undefined)
    expect(enabled).toBe(false)
  })

  it('is false when VITE_SANDY_ENABLED is the empty string', async () => {
    expect(await loadFlag("")).toBe(false)
  })

  it('is false when VITE_SANDY_ENABLED is "false"', async () => {
    expect(await loadFlag("false")).toBe(false)
  })

  it('is false for a truthy-looking but non-"true" string ("1")', async () => {
    expect(await loadFlag("1")).toBe(false)
  })

  it('is false for "yes"', async () => {
    expect(await loadFlag("yes")).toBe(false)
  })

  it('requires an exact, case-sensitive "true" - "TRUE" stays false', async () => {
    expect(await loadFlag("TRUE")).toBe(false)
  })

  it('requires no surrounding whitespace - " true " stays false', async () => {
    expect(await loadFlag(" true ")).toBe(false)
  })
})

describe("SANDY_ENABLED - re-evaluation is env-driven, not cached across loads", () => {
  it("flips with the stubbed env value on each fresh module load", async () => {
    // off → on → off proves the constant is recomputed from import.meta.env
    // every time the module is re-imported, not memoized across stubs.
    expect(await loadFlag("false")).toBe(false)
    expect(await loadFlag("true")).toBe(true)
    expect(await loadFlag(undefined)).toBe(false)
  })

  it("always resolves to a primitive boolean (never the raw string)", async () => {
    const on = await loadFlag("true")
    const off = await loadFlag("nope")
    expect(on).toStrictEqual(true)
    expect(off).toStrictEqual(false)
    // The exported value must be the result of `=== "true"`, i.e. a boolean,
    // not the underlying env string.
    expect(on).not.toBe("true")
  })
})
