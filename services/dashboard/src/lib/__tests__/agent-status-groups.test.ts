/**
 * Coverage suite for lib/agent-status-groups - the single source of
 * truth for the running / paused / terminal status buckets.
 *
 * The module is pure (no I/O, no React, no module deps): three exported
 * ReadonlySet constants and three predicate functions. Every branch is
 * driven directly through crafted StatusInputs. No mocks required.
 * Vitest, jsdom environment (config default).
 */
import { describe, it, expect } from "vitest"
import {
  RUNNING_STATUSES,
  PAUSED_STATUSES,
  TERMINAL_STATUSES,
  isRunningStatus,
  isPausedStatus,
  isTerminalStatus,
} from "../agent-status-groups"
import type { StatusInputs } from "../agent-status-groups"

describe("exported status sets", () => {
  it("RUNNING_STATUSES contains the queued/active members incl. pending", () => {
    for (const s of [
      "running",
      "active",
      "executing",
      "in_progress",
      "thinking",
      "tool_running",
      "resumed",
      "pending",
    ]) {
      expect(RUNNING_STATUSES.has(s)).toBe(true)
    }
    expect(RUNNING_STATUSES.size).toBe(8)
  })

  it("PAUSED_STATUSES contains the waiting-on-input members", () => {
    for (const s of [
      "paused",
      "blocked",
      "needs_input",
      "awaiting_user",
      "awaiting_input",
      "waiting_for_user",
      "clarification_needed",
    ]) {
      expect(PAUSED_STATUSES.has(s)).toBe(true)
    }
    expect(PAUSED_STATUSES.size).toBe(7)
  })

  it("TERMINAL_STATUSES contains the finished members", () => {
    for (const s of ["completed", "failed", "cancelled", "stopped"]) {
      expect(TERMINAL_STATUSES.has(s)).toBe(true)
    }
    expect(TERMINAL_STATUSES.size).toBe(4)
  })

  it("the three buckets are mutually exclusive", () => {
    const all = [...RUNNING_STATUSES, ...PAUSED_STATUSES, ...TERMINAL_STATUSES]
    const overlap = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
      [...a].some((x) => b.has(x))
    expect(overlap(RUNNING_STATUSES, PAUSED_STATUSES)).toBe(false)
    expect(overlap(RUNNING_STATUSES, TERMINAL_STATUSES)).toBe(false)
    expect(overlap(PAUSED_STATUSES, TERMINAL_STATUSES)).toBe(false)
    // No duplicates across the union.
    expect(new Set(all).size).toBe(all.length)
  })
})

describe("isRunningStatus", () => {
  it("returns false when lifecycle_phase is 'blocked' (overrides everything)", () => {
    // Even a normally-running status is forced false by the blocked phase.
    expect(isRunningStatus({ status: "running", lifecycle_phase: "blocked" })).toBe(false)
    expect(isRunningStatus({ status: "pending", lifecycle_phase: "blocked" })).toBe(false)
  })

  it("returns false for a null/undefined/empty status", () => {
    expect(isRunningStatus({ status: null })).toBe(false)
    expect(isRunningStatus({ status: undefined })).toBe(false)
    expect(isRunningStatus({ status: "" })).toBe(false)
  })

  it("returns true for every RUNNING status (incl. pending)", () => {
    for (const s of RUNNING_STATUSES) {
      expect(isRunningStatus({ status: s })).toBe(true)
    }
  })

  it("returns false for a PAUSED status", () => {
    expect(isRunningStatus({ status: "paused" })).toBe(false)
    expect(isRunningStatus({ status: "awaiting_input" })).toBe(false)
  })

  it("returns false for a TERMINAL status", () => {
    expect(isRunningStatus({ status: "completed" })).toBe(false)
    expect(isRunningStatus({ status: "failed" })).toBe(false)
  })

  it("returns false for an unknown status not in any bucket", () => {
    expect(isRunningStatus({ status: "totally_unknown" })).toBe(false)
  })

  it("ignores a non-blocked lifecycle_phase and uses the status bucket", () => {
    expect(isRunningStatus({ status: "running", lifecycle_phase: "normal" })).toBe(true)
    expect(isRunningStatus({ status: "running", lifecycle_phase: null })).toBe(true)
  })
})

describe("isPausedStatus", () => {
  it("returns true when lifecycle_phase is 'blocked' regardless of status", () => {
    expect(isPausedStatus({ status: "running", lifecycle_phase: "blocked" })).toBe(true)
    expect(isPausedStatus({ status: "completed", lifecycle_phase: "blocked" })).toBe(true)
    // Blocked phase wins even when status itself is missing.
    expect(isPausedStatus({ status: null, lifecycle_phase: "blocked" })).toBe(true)
  })

  it("returns false for a null/undefined/empty status when not blocked", () => {
    expect(isPausedStatus({ status: null })).toBe(false)
    expect(isPausedStatus({ status: undefined })).toBe(false)
    expect(isPausedStatus({ status: "" })).toBe(false)
  })

  it("returns true for every PAUSED status", () => {
    for (const s of PAUSED_STATUSES) {
      expect(isPausedStatus({ status: s })).toBe(true)
    }
  })

  it("returns false for a RUNNING status when not blocked", () => {
    expect(isPausedStatus({ status: "running" })).toBe(false)
    expect(isPausedStatus({ status: "pending" })).toBe(false)
  })

  it("returns false for a TERMINAL status when not blocked", () => {
    expect(isPausedStatus({ status: "completed" })).toBe(false)
  })

  it("returns false for an unknown status when not blocked", () => {
    expect(isPausedStatus({ status: "totally_unknown" })).toBe(false)
    expect(isPausedStatus({ status: "pending", lifecycle_phase: "normal" })).toBe(false)
  })
})

describe("isTerminalStatus", () => {
  it("returns false for a null/undefined/empty status", () => {
    expect(isTerminalStatus({ status: null })).toBe(false)
    expect(isTerminalStatus({ status: undefined })).toBe(false)
    expect(isTerminalStatus({ status: "" })).toBe(false)
  })

  it("returns true for every TERMINAL status", () => {
    for (const s of TERMINAL_STATUSES) {
      expect(isTerminalStatus({ status: s })).toBe(true)
    }
  })

  it("returns false for RUNNING / PAUSED / unknown statuses", () => {
    expect(isTerminalStatus({ status: "running" })).toBe(false)
    expect(isTerminalStatus({ status: "paused" })).toBe(false)
    expect(isTerminalStatus({ status: "totally_unknown" })).toBe(false)
  })

  it("ignores lifecycle_phase entirely (terminal is status-only)", () => {
    // lifecycle_phase=blocked must NOT make a terminal check flip.
    const blockedRunning: StatusInputs = {
      status: "running",
      lifecycle_phase: "blocked",
    }
    expect(isTerminalStatus(blockedRunning)).toBe(false)
    expect(
      isTerminalStatus({ status: "completed", lifecycle_phase: "blocked" }),
    ).toBe(true)
  })
})

describe("bucket consistency across predicates", () => {
  it("a running status is running-only", () => {
    const inputs: StatusInputs = { status: "executing" }
    expect(isRunningStatus(inputs)).toBe(true)
    expect(isPausedStatus(inputs)).toBe(false)
    expect(isTerminalStatus(inputs)).toBe(false)
  })

  it("a paused status is paused-only", () => {
    const inputs: StatusInputs = { status: "needs_input" }
    expect(isRunningStatus(inputs)).toBe(false)
    expect(isPausedStatus(inputs)).toBe(true)
    expect(isTerminalStatus(inputs)).toBe(false)
  })

  it("a terminal status is terminal-only", () => {
    const inputs: StatusInputs = { status: "cancelled" }
    expect(isRunningStatus(inputs)).toBe(false)
    expect(isPausedStatus(inputs)).toBe(false)
    expect(isTerminalStatus(inputs)).toBe(true)
  })

  it("blocked phase pins running=false and paused=true", () => {
    const inputs: StatusInputs = { status: "running", lifecycle_phase: "blocked" }
    expect(isRunningStatus(inputs)).toBe(false)
    expect(isPausedStatus(inputs)).toBe(true)
  })
})
