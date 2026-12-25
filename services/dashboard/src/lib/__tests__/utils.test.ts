/**
 * Tests for the `cn` class-name helper (clsx + tailwind-merge).
 *
 * `cn` is a tiny pure helper, but it has two distinct responsibilities
 * worth pinning: (1) clsx semantics - variadic args, arrays, objects,
 * and falsy filtering; (2) tailwind-merge semantics - later conflicting
 * Tailwind utilities win over earlier ones. We assert the observable
 * output for each.
 */
import { describe, it, expect } from "vitest"
import { cn } from "../utils"

describe("cn - clsx pass-through semantics", () => {
  it("joins multiple plain string arguments with a space", () => {
    expect(cn("foo", "bar")).toBe("foo bar")
  })

  it("returns a single class unchanged", () => {
    expect(cn("foo")).toBe("foo")
  })

  it("returns an empty string when given no arguments", () => {
    expect(cn()).toBe("")
  })

  it("drops falsy values (false, null, undefined, 0, empty string)", () => {
    expect(cn("foo", false, null, undefined, 0, "", "bar")).toBe("foo bar")
  })

  it("evaluates conditional object syntax, keeping only truthy keys", () => {
    expect(cn({ foo: true, bar: false, baz: true })).toBe("foo baz")
  })

  it("flattens nested arrays of class values", () => {
    expect(cn(["foo", ["bar", "baz"]])).toBe("foo bar baz")
  })

  it("mixes strings, arrays, and objects in one call", () => {
    expect(cn("a", ["b", { c: true, d: false }], { e: true })).toBe("a b c e")
  })

  it("returns an empty string when all inputs are falsy", () => {
    expect(cn(false, null, undefined, "")).toBe("")
  })
})

describe("cn - tailwind-merge conflict resolution", () => {
  it("keeps the last conflicting utility in the same group (padding)", () => {
    // p-2 and p-4 conflict; tailwind-merge keeps the later one.
    expect(cn("p-2", "p-4")).toBe("p-4")
  })

  it("keeps non-conflicting utilities side by side", () => {
    expect(cn("px-2", "py-4")).toBe("px-2 py-4")
  })

  it("later text color overrides an earlier text color", () => {
    expect(cn("text-red-500", "text-blue-500")).toBe("text-blue-500")
  })

  it("resolves conflicts that arrive via conditional objects", () => {
    // bg-red-500 then bg-green-500 (both truthy) -> later wins.
    expect(cn({ "bg-red-500": true }, { "bg-green-500": true })).toBe(
      "bg-green-500",
    )
  })

  it("does not merge across distinct property groups (margin vs padding)", () => {
    expect(cn("m-2", "p-4")).toBe("m-2 p-4")
  })

  it("merges duplicates and conflicts together in one expression", () => {
    expect(cn("px-2 py-2", "px-4")).toBe("py-2 px-4")
  })
})
