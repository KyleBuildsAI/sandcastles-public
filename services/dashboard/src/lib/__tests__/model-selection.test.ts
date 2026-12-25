/**
 * Coverage suite for lib/model-selection - the shared selectable-model
 * filter. The module is pure (no I/O, no React, no module deps), so
 * every branch of getSelectableModels / isFavorited / isUnhealthy is
 * exercised directly through crafted model lists. No mocks required.
 * Vitest, jsdom environment (config default).
 */
import { describe, it, expect } from "vitest"
import {
  getSelectableModels,
  isFavorited,
  isUnhealthy,
} from "../model-selection"
import type { SelectableModelLike, SelectableOpts } from "../model-selection"

// ---- helpers -------------------------------------------------------

function model(
  name: string,
  over: Partial<SelectableModelLike> = {},
): SelectableModelLike {
  return { name, ...over }
}

// A spread of models across every relevant flag combination.
const FAV_ENABLED_WORKING = model("fav-en-ok", {
  favorited: true,
  enabled: true,
  health_status: "working",
})
const FAV_DISABLED_FAILED = model("fav-dis-fail", {
  favorited: true,
  enabled: false,
  health_status: "failed",
})
const FAV_ENABLED_FAILED = model("fav-en-fail", {
  favorited: true,
  enabled: true,
  health_status: "failed",
})
const FAV_UNTESTED_NULL = model("fav-untested", {
  favorited: true,
  health_status: null,
})
const FAV_UNTESTED_UNKNOWN = model("fav-unknown", {
  favorited: true,
  health_status: "unknown",
})
const NOTFAV_ENABLED = model("notfav-en", {
  favorited: false,
  enabled: true,
  health_status: "working",
})
const FAV_MISSING_FLAG = model("fav-flag-missing") // favorited undefined

// ---- getSelectableModels: includeAllModels branch -----------------

describe("getSelectableModels - includeAllModels", () => {
  it("defaults to favorites-only when opts omitted", () => {
    const out = getSelectableModels([FAV_ENABLED_WORKING, NOTFAV_ENABLED])
    expect(out).toEqual([FAV_ENABLED_WORKING])
  })

  it("favorites-only when includeAllModels is explicitly false", () => {
    const out = getSelectableModels(
      [FAV_ENABLED_WORKING, NOTFAV_ENABLED],
      { includeAllModels: false },
    )
    expect(out).toEqual([FAV_ENABLED_WORKING])
  })

  it("treats undefined favorited as not-favorited (strict === true)", () => {
    const out = getSelectableModels([FAV_MISSING_FLAG, FAV_ENABLED_WORKING])
    expect(out).toEqual([FAV_ENABLED_WORKING])
  })

  it("returns the full list when includeAllModels is true", () => {
    const all = [FAV_ENABLED_WORKING, NOTFAV_ENABLED, FAV_MISSING_FLAG]
    const out = getSelectableModels(all, { includeAllModels: true })
    expect(out).toEqual(all)
  })

  it("only `true` opts in - a truthy non-true value still filters", () => {
    // exercises the `=== true` guard, not mere truthiness
    const opts = { includeAllModels: 1 } as unknown as SelectableOpts
    const out = getSelectableModels([FAV_ENABLED_WORKING, NOTFAV_ENABLED], opts)
    expect(out).toEqual([FAV_ENABLED_WORKING])
  })

  it("returns a fresh array (copy) under includeAllModels, not the input ref", () => {
    const all = [FAV_ENABLED_WORKING]
    const out = getSelectableModels(all, { includeAllModels: true })
    expect(out).not.toBe(all)
    expect(out).toEqual(all)
  })

  it("returns an empty array when nothing is favorited", () => {
    const out = getSelectableModels([NOTFAV_ENABLED, FAV_MISSING_FLAG])
    expect(out).toEqual([])
  })

  it("handles an empty input list", () => {
    expect(getSelectableModels([])).toEqual([])
    expect(getSelectableModels([], { includeAllModels: true })).toEqual([])
  })
})

// ---- getSelectableModels: excludeDisabled branch ------------------

describe("getSelectableModels - excludeDisabled", () => {
  it("keeps disabled favorites when excludeDisabled is omitted", () => {
    const out = getSelectableModels([FAV_ENABLED_WORKING, FAV_DISABLED_FAILED])
    expect(out).toEqual([FAV_ENABLED_WORKING, FAV_DISABLED_FAILED])
  })

  it("drops disabled models when excludeDisabled is true", () => {
    const out = getSelectableModels(
      [FAV_ENABLED_WORKING, FAV_DISABLED_FAILED],
      { excludeDisabled: true },
    )
    expect(out).toEqual([FAV_ENABLED_WORKING])
  })

  it("treats undefined enabled as enabled (enabled !== false)", () => {
    // FAV_UNTESTED_NULL has no `enabled` flag → must survive the filter
    const out = getSelectableModels([FAV_UNTESTED_NULL], {
      excludeDisabled: true,
    })
    expect(out).toEqual([FAV_UNTESTED_NULL])
  })

  it("combines with includeAllModels - drops disabled across the full list", () => {
    const out = getSelectableModels(
      [FAV_ENABLED_WORKING, FAV_DISABLED_FAILED, NOTFAV_ENABLED],
      { includeAllModels: true, excludeDisabled: true },
    )
    expect(out).toEqual([FAV_ENABLED_WORKING, NOTFAV_ENABLED])
  })
})

// ---- getSelectableModels: excludeUnhealthy branch -----------------

describe("getSelectableModels - excludeUnhealthy", () => {
  it("keeps failed favorites when excludeUnhealthy is omitted", () => {
    const out = getSelectableModels([FAV_ENABLED_WORKING, FAV_ENABLED_FAILED])
    expect(out).toEqual([FAV_ENABLED_WORKING, FAV_ENABLED_FAILED])
  })

  it("drops only the explicit 'failed' bucket", () => {
    const out = getSelectableModels(
      [
        FAV_ENABLED_WORKING,
        FAV_ENABLED_FAILED,
        FAV_UNTESTED_NULL,
        FAV_UNTESTED_UNKNOWN,
      ],
      { excludeUnhealthy: true },
    )
    expect(out).toEqual([
      FAV_ENABLED_WORKING,
      FAV_UNTESTED_NULL,
      FAV_UNTESTED_UNKNOWN,
    ])
  })

  it("keeps untested ('unknown' / null) models so fresh installs aren't empty", () => {
    const out = getSelectableModels(
      [FAV_UNTESTED_NULL, FAV_UNTESTED_UNKNOWN],
      { excludeUnhealthy: true },
    )
    expect(out).toEqual([FAV_UNTESTED_NULL, FAV_UNTESTED_UNKNOWN])
  })

  it("combines with includeAllModels - drops failed across the full list", () => {
    const out = getSelectableModels(
      [FAV_ENABLED_WORKING, FAV_ENABLED_FAILED, NOTFAV_ENABLED],
      { includeAllModels: true, excludeUnhealthy: true },
    )
    expect(out).toEqual([FAV_ENABLED_WORKING, NOTFAV_ENABLED])
  })
})

// ---- getSelectableModels: all filters together --------------------

describe("getSelectableModels - all flags combined", () => {
  it("applies favorites + excludeDisabled + excludeUnhealthy in sequence", () => {
    const out = getSelectableModels(
      [
        FAV_ENABLED_WORKING, // favorited, enabled, working → keep
        FAV_DISABLED_FAILED, // favorited but disabled → dropped by excludeDisabled
        FAV_ENABLED_FAILED, // favorited, enabled, failed → dropped by excludeUnhealthy
        FAV_UNTESTED_NULL, // favorited, untested → keep
        NOTFAV_ENABLED, // not favorited → dropped by favorites filter
      ],
      { excludeDisabled: true, excludeUnhealthy: true },
    )
    expect(out).toEqual([FAV_ENABLED_WORKING, FAV_UNTESTED_NULL])
  })

  it("Models-page profile: includeAll, no exclusions - shows everything", () => {
    const all = [
      FAV_ENABLED_WORKING,
      FAV_DISABLED_FAILED,
      FAV_ENABLED_FAILED,
      NOTFAV_ENABLED,
    ]
    const out = getSelectableModels(all, { includeAllModels: true })
    expect(out).toEqual(all)
  })
})

// ---- isFavorited ---------------------------------------------------

describe("isFavorited", () => {
  const list = [FAV_ENABLED_WORKING, NOTFAV_ENABLED, FAV_MISSING_FLAG]

  it("returns false for a null name", () => {
    expect(isFavorited(list, null)).toBe(false)
  })

  it("returns false for an undefined name", () => {
    expect(isFavorited(list, undefined)).toBe(false)
  })

  it("returns false for an empty-string name (falsy guard)", () => {
    expect(isFavorited(list, "")).toBe(false)
  })

  it("returns true when the named model exists and is favorited", () => {
    expect(isFavorited(list, "fav-en-ok")).toBe(true)
  })

  it("returns false when the named model exists but is not favorited", () => {
    expect(isFavorited(list, "notfav-en")).toBe(false)
  })

  it("returns false when the named model exists but favorited is undefined", () => {
    expect(isFavorited(list, "fav-flag-missing")).toBe(false)
  })

  it("returns false when the name is not in the list (optional-chain miss)", () => {
    expect(isFavorited(list, "does-not-exist")).toBe(false)
  })

  it("returns false against an empty list", () => {
    expect(isFavorited([], "anything")).toBe(false)
  })
})

// ---- isUnhealthy ---------------------------------------------------

describe("isUnhealthy", () => {
  const list = [
    FAV_ENABLED_FAILED,
    FAV_ENABLED_WORKING,
    FAV_UNTESTED_NULL,
    FAV_UNTESTED_UNKNOWN,
  ]

  it("returns false for a null name", () => {
    expect(isUnhealthy(list, null)).toBe(false)
  })

  it("returns false for an undefined name", () => {
    expect(isUnhealthy(list, undefined)).toBe(false)
  })

  it("returns false for an empty-string name (falsy guard)", () => {
    expect(isUnhealthy(list, "")).toBe(false)
  })

  it("returns true when the named model's health is 'failed'", () => {
    expect(isUnhealthy(list, "fav-en-fail")).toBe(true)
  })

  it("returns false for a 'working' model", () => {
    expect(isUnhealthy(list, "fav-en-ok")).toBe(false)
  })

  it("returns false for a null health_status", () => {
    expect(isUnhealthy(list, "fav-untested")).toBe(false)
  })

  it("returns false for an 'unknown' health_status", () => {
    expect(isUnhealthy(list, "fav-unknown")).toBe(false)
  })

  it("returns false when the name is not in the list (optional-chain miss)", () => {
    expect(isUnhealthy(list, "does-not-exist")).toBe(false)
  })

  it("returns false against an empty list", () => {
    expect(isUnhealthy([], "anything")).toBe(false)
  })
})
