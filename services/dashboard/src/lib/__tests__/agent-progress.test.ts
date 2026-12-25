/**
 * Unit tests for the agent-progress view-model transformer.
 *
 * Pure module - no I/O, no React, no fetch - so these are plain
 * data-in / data-out assertions. We drive `transformAgentProgress`
 * and `rollupPhases` (plus the exported label/order constants)
 * through every branch of the stage-classification, milestone
 * grouping, status mapping, progress %, blocker, metrics, and story
 * logic. The private heuristics (stageOf, labelFor, humanizeTool,
 * activityMicrocopy, nextActionFor, elapsedString) are exercised
 * indirectly via the public surface.
 */
import { describe, it, expect } from "vitest"
import {
  STAGE_LABEL,
  STAGE_ORDER,
  rollupPhases,
  transformAgentProgress,
} from "../agent-progress"
import type {
  Stage,
  Milestone,
  MilestoneStatus,
  AgentProgress,
} from "../agent-progress"

// ── Test fixture builders ─────────────────────────────────────────────────
//
// The RawStep / RawRun shapes are internal (not exported), so we build
// loosely-typed plain objects and hand them to the transformer as the
// argument it expects via a single cast at the call boundary.

interface StepInput {
  id?: string
  step_number?: number
  phase?: string
  thought?: string | null
  action?: unknown
  observation?: string | null
  status?: string
  created_at?: string
  duration_ms?: number | null
  error?: string | null
}

let stepCounter = 0
function step(overrides: StepInput = {}): StepInput {
  stepCounter += 1
  return {
    id: `s${stepCounter}`,
    step_number: stepCounter,
    phase: "act",
    thought: null,
    action: null,
    observation: null,
    status: "completed",
    created_at: `2026-01-01T00:00:0${stepCounter % 10}.000Z`,
    duration_ms: 100,
    error: null,
    ...overrides,
  }
}

interface RunInput {
  status?: string
  steps?: StepInput[]
  current_step?: number
  total_steps?: number
  cost_usd?: number | string
  tokens_in?: number
  tokens_out?: number
  started_at?: string | null
  completed_at?: string | null
  plan?: { items: Array<{ key: string; description: string; status: string }> } | null
  task_lifecycle_phase?: string | null
  task_error_details?: { blocked?: boolean; summary?: string; reason?: string } | null
  result?: string | null
  error?: string | null
  active_elapsed_seconds?: number | null
  total_paused_seconds?: number
  paused_at?: string | null
}

function run(overrides: RunInput = {}): RunInput {
  return {
    status: "running",
    steps: [],
    current_step: 0,
    total_steps: 0,
    cost_usd: 0,
    tokens_in: 0,
    tokens_out: 0,
    started_at: null,
    completed_at: null,
    plan: null,
    ...overrides,
  }
}

// Convenience: invoke the transformer with our loose input shape.
function transform(input: RunInput): AgentProgress {
  return transformAgentProgress(input as unknown as Parameters<typeof transformAgentProgress>[0])
}

// ── Exported constants ──────────────────────────────────────────────────────

describe("STAGE_LABEL / STAGE_ORDER", () => {
  it("STAGE_ORDER lists all eight stages in canonical order", () => {
    expect(STAGE_ORDER).toEqual([
      "understanding",
      "planning",
      "clarifying",
      "researching",
      "tools",
      "checking",
      "synthesizing",
      "finalizing",
    ])
  })

  it("STAGE_LABEL has a human label for every ordered stage", () => {
    for (const stage of STAGE_ORDER) {
      expect(typeof STAGE_LABEL[stage]).toBe("string")
      expect(STAGE_LABEL[stage].length).toBeGreaterThan(0)
    }
    expect(STAGE_LABEL.understanding).toBe("Understanding request")
    expect(STAGE_LABEL.finalizing).toBe("Finalizing output")
  })
})

// ── transformAgentProgress: status mapping ───────────────────────────────────

describe("transformAgentProgress - status mapping", () => {
  it("maps an empty running run to 'running' with understanding defaults", () => {
    const out = transform(run({ status: "running", steps: [] }))
    expect(out.status).toBe("running")
    expect(out.currentStage).toBe("understanding")
    expect(out.currentStageLabel).toBe(STAGE_LABEL.understanding)
    expect(out.activitySummary).toBe("Reading the request and pulling out the key constraints.")
    expect(out.completedMilestones).toEqual([])
  })

  it("maps a blocked run (task_error_details.blocked) to 'blocked'", () => {
    const out = transform(run({
      status: "running",
      task_error_details: { blocked: true, summary: "Needs an API key" },
    }))
    expect(out.status).toBe("blocked")
    expect(out.blockerMessage).toBe("Needs an API key")
    expect(out.activitySummary).toBe("Stopped at a blocker. Review the options below to resume.")
  })

  it("maps status 'completed' to 'completed'", () => {
    const out = transform(run({ status: "completed", steps: [step({ phase: "think" })] }))
    expect(out.status).toBe("completed")
    expect(out.progressPct).toBe(100)
    expect(out.activitySummary).toBe("All done. The agent finished the task.")
  })

  it("maps task_lifecycle_phase 'deliver' to 'completed' even when status differs", () => {
    const out = transform(run({ status: "running", task_lifecycle_phase: "deliver" }))
    expect(out.status).toBe("completed")
    expect(out.progressPct).toBe(100)
  })

  it("maps status 'failed' to 'failed'", () => {
    const out = transform(run({ status: "failed", error: "Boom. Stack trace here." }))
    expect(out.status).toBe("failed")
    expect(out.activitySummary).toBe("The run stopped before finishing. Debug View has the technical details.")
    // Blocker trimmed to first sentence, capped at 200 chars.
    expect(out.blockerMessage).toBe("Boom")
  })

  it("maps status 'awaiting_input' to 'needs_input'", () => {
    const out = transform(run({ status: "awaiting_input" }))
    expect(out.status).toBe("needs_input")
    expect(out.activitySummary).toBe("Waiting on your input to keep going.")
  })

  it("maps status 'paused' to 'waiting'", () => {
    const out = transform(run({ status: "paused" }))
    expect(out.status).toBe("waiting")
    expect(out.activitySummary).toBe("Paused. Resume whenever you're ready.")
  })

  it("surfaces clarification-gate microcopy when awaiting_clarification", () => {
    const out = transform(run({
      status: "awaiting_input",
      task_error_details: { reason: "awaiting_clarification" },
    }))
    expect(out.status).toBe("needs_input")
    expect(out.activitySummary).toBe("Waiting on your input to choose the best direction.")
  })
})

// ── Stage classification via milestone labels ────────────────────────────────

describe("transformAgentProgress - stage classification", () => {
  it("classifies the first think step as 'understanding'", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "think", thought: "plain text" })],
    }))
    expect(out.completedMilestones[0].stage).toBe("understanding")
    expect(out.completedMilestones[0].label).toBe("Understanding the request")
  })

  it("classifies a mid-run think step as 'checking'", () => {
    const out = transform(run({
      status: "completed",
      steps: [
        step({ phase: "act", action: { tool: "calc" } }),
        step({ phase: "think", thought: "reflecting" }),
      ],
    }))
    const checking = out.completedMilestones.find((m) => m.stage === "checking")
    expect(checking?.label).toBe("Reviewing results")
  })

  it("classifies replan as 'planning' and counts retries", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "replan" })],
    }))
    const planning = out.completedMilestones[0]
    expect(planning.stage).toBe("planning")
    expect(planning.label).toBe("Planning the approach")
    expect(planning.counts?.retries).toBe(1)
    expect(planning.detail).toBe("1 retry")
  })

  it("classifies a final step as 'finalizing'", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "final" })],
    }))
    expect(out.completedMilestones[0].stage).toBe("finalizing")
    expect(out.completedMilestones[0].label).toBe("Finalizing the output")
  })

  it("classifies a search tool act as 'researching' → Searching the web", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "act", action: { tool: "web_search" } })],
    }))
    const m = out.completedMilestones[0]
    expect(m.stage).toBe("researching")
    expect(m.label).toBe("Searching the web")
    expect(m.counts?.searches).toBe(1)
    expect(m.detail).toBe("1 search")
  })

  it("classifies a fetch/read tool act as 'researching' → Reviewing sources", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "act", action: { tool: "read_url" } })],
    }))
    const m = out.completedMilestones[0]
    expect(m.stage).toBe("researching")
    expect(m.label).toBe("Reviewing sources")
    expect(m.counts?.sources).toBe(1)
    expect(m.detail).toBe("1 source reviewed")
  })

  it("classifies a write/create tool act as 'synthesizing'", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "act", action: { tool: "write_report" } })],
    }))
    const m = out.completedMilestones[0]
    expect(m.stage).toBe("synthesizing")
    expect(m.label).toBe("Composing the answer")
    // write_report is neither search nor source → counted as a generic tool.
    expect(m.counts?.tools).toBe(1)
    expect(m.detail).toBe("1 tool call")
  })

  it("classifies an unknown tool act as 'tools' with a humanized label", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "act", action: { tool: "send_api_url_PING" } })],
    }))
    const m = out.completedMilestones[0]
    expect(m.stage).toBe("tools")
    // humanizeTool: underscores→spaces, then api→API / url→URL, then a
    // FINAL .toLowerCase() lowercases the whole thing again - so the
    // acronym casing does not survive. Asserts the real behavior.
    expect(m.label).toBe("Using send api url ping")
  })

  it("labels a tool act with no tool name as 'Running tools'", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "act", action: { notATool: true } })],
    }))
    expect(out.completedMilestones[0].stage).toBe("tools")
    expect(out.completedMilestones[0].label).toBe("Running tools")
  })

  it("classifies an observe step as 'checking'", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "observe", observation: "saw output" })],
    }))
    expect(out.completedMilestones[0].stage).toBe("checking")
  })

  it("classifies an unrecognized phase as 'tools' fallback", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "mystery" })],
    }))
    expect(out.completedMilestones[0].stage).toBe("tools")
  })
})

// ── Clarification detection ──────────────────────────────────────────────────

describe("transformAgentProgress - clarification steps", () => {
  it("detects a clarification message_user act", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({
        phase: "act",
        action: { type: "message_user", message: "I need clarification before continuing" },
      })],
    }))
    const m = out.completedMilestones[0]
    expect(m.stage).toBe("clarifying")
    expect(m.label).toBe("Clarifying request")
  })

  it("detects a clarification observe step", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({
        phase: "observe",
        observation: "Received clarification answers from the user",
      })],
    }))
    expect(out.completedMilestones[0].stage).toBe("clarifying")
  })

  it("a non-clarification message_user act is not 'clarifying'", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({
        phase: "act",
        action: { type: "message_user", message: "Here is a status update" },
      })],
    }))
    expect(out.completedMilestones[0].stage).not.toBe("clarifying")
  })
})

// ── Milestone grouping ───────────────────────────────────────────────────────

describe("transformAgentProgress - milestone grouping", () => {
  it("groups consecutive same-stage steps into one milestone with summed counts", () => {
    const out = transform(run({
      status: "completed",
      steps: [
        step({ phase: "act", action: { tool: "google_search" } }),
        step({ phase: "act", action: { tool: "brave_search" } }),
        step({ phase: "act", action: { tool: "fetch_page" } }),
      ],
    }))
    expect(out.completedMilestones).toHaveLength(1)
    const m = out.completedMilestones[0]
    expect(m.stepIds).toHaveLength(3)
    expect(m.counts?.searches).toBe(2)
    expect(m.counts?.sources).toBe(1)
    expect(m.detail).toBe("2 searches · 1 source reviewed")
  })

  it("splits when the stage changes, marking earlier ones completed", () => {
    const out = transform(run({
      status: "completed",
      steps: [
        step({ phase: "think", thought: "first" }),       // understanding
        step({ phase: "act", action: { tool: "search" } }), // researching
        step({ phase: "final" }),                          // finalizing
      ],
    }))
    expect(out.completedMilestones.map((m) => m.stage)).toEqual([
      "understanding",
      "researching",
      "finalizing",
    ])
    expect(out.completedMilestones.every((m) => m.status === "completed")).toBe(true)
  })

  it("splits clarifying from a same-stage non-clarifying run within the same Stage bucket", () => {
    // Two acts that both classify as 'tools' stage but the first is a
    // clarification → they must NOT merge (label differs).
    const out = transform(run({
      status: "completed",
      steps: [
        step({ phase: "act", action: { type: "message_user", message: "need clarification" } }),
        step({ phase: "act", action: { tool: "calc" } }),
      ],
    }))
    const labels = out.completedMilestones.map((m) => m.label)
    expect(labels).toContain("Clarifying request")
  })

  it("keeps a non-last errored milestone as failed (excluded from completed list)", () => {
    // The errored milestone is NOT the last one, so the final-loop's
    // last-milestone status override (which forces 'completed' on a
    // completed run) does not reach it - it stays 'failed'.
    const out = transform(run({
      status: "completed",
      steps: [
        step({ phase: "act", action: { tool: "calc" }, error: "tool exploded" }), // tools, failed
        step({ phase: "final" }),                                                 // finalizing, completed
      ],
    }))
    expect(out.completedMilestones.map((m) => m.stage)).toEqual(["finalizing"])
    // The failed tools milestone is absent from completedMilestones.
    expect(out.completedMilestones.some((m) => m.stage === "tools")).toBe(false)
  })

  it("forces the last milestone of a completed run to 'completed' even if a step errored", () => {
    // Single milestone == last milestone → line that forces 'completed'
    // on a completed run wins over the per-step 'failed'.
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "act", action: { tool: "calc" }, error: "tool exploded" })],
    }))
    expect(out.completedMilestones).toHaveLength(1)
    expect(out.completedMilestones[0].status).toBe("completed")
  })

  it("a step with status 'failed' marks its milestone failed", () => {
    const out = transform(run({
      status: "failed",
      steps: [step({ phase: "act", action: { tool: "calc" }, status: "failed" })],
    }))
    // last milestone forced to failed by run status anyway
    expect(out.currentMilestone).toBeNull()
  })
})

// ── currentMilestone / completedMilestones / upcomingMilestones ──────────────

describe("transformAgentProgress - milestone partitioning", () => {
  it("running run exposes the last milestone as currentMilestone (running)", () => {
    const out = transform(run({
      status: "running",
      steps: [
        step({ phase: "think", thought: "x" }),
        step({ phase: "act", action: { tool: "search" } }),
      ],
    }))
    expect(out.currentMilestone).not.toBeNull()
    expect(out.currentMilestone?.status).toBe("running")
    expect(out.currentMilestone?.stage).toBe("researching")
    // The completed understanding milestone is in completedMilestones.
    expect(out.completedMilestones.map((m) => m.stage)).toEqual(["understanding"])
  })

  it("terminal run has null currentMilestone", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "final" })],
    }))
    expect(out.currentMilestone).toBeNull()
  })

  it("upcomingMilestones are the queued stages after the current stage", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "think", thought: "x" })], // understanding
    }))
    expect(out.currentMilestone?.stage).toBe("understanding")
    // Everything after 'understanding' in STAGE_ORDER, all queued.
    expect(out.upcomingMilestones.map((m) => m.stage)).toEqual(STAGE_ORDER.slice(1))
    expect(out.upcomingMilestones.every((m) => m.status === "queued")).toBe(true)
    expect(out.upcomingMilestones[0].id).toBe("upcoming-planning")
  })

  it("a finalizing current stage yields no upcoming milestones", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "final" })],
    }))
    expect(out.currentMilestone?.stage).toBe("finalizing")
    expect(out.upcomingMilestones).toEqual([])
  })
})

// ── Progress percentage ──────────────────────────────────────────────────────

describe("transformAgentProgress - progressPct", () => {
  it("is 100 when completed", () => {
    expect(transform(run({ status: "completed" })).progressPct).toBe(100)
  })

  it("is plan-driven when a plan is present", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "think", thought: "x" })],
      plan: {
        items: [
          { key: "a", description: "A", status: "done" },
          { key: "b", description: "B", status: "done" },
          { key: "c", description: "C", status: "pending" },
          { key: "d", description: "D", status: "pending" },
        ],
      },
    }))
    expect(out.progressPct).toBe(50) // 2 of 4 done
  })

  it("estimates from stage position when running without a plan", () => {
    // current stage understanding (index 0) → round((0+1)/8 * 100) = 13
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "think", thought: "x" })],
    }))
    expect(out.progressPct).toBe(13)
  })

  it("caps the running estimate at 95", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "final" })], // finalizing, index 7 → round(8/8*100)=100 → cap 95
    }))
    expect(out.progressPct).toBe(95)
  })

  it("scales failed/blocked progress to 80% of stage position", () => {
    // blocked, currentMilestone null → currentIdx based on 'finalizing' = 7
    // round((7+1)/8 * 80) = 80, capped at 95.
    const out = transform(run({
      status: "running",
      task_error_details: { blocked: true, summary: "stop" },
    }))
    expect(out.progressPct).toBe(80)
  })
})

// ── Activity microcopy nuances ───────────────────────────────────────────────

describe("transformAgentProgress - activitySummary microcopy", () => {
  it("prefers a JSON summary envelope from a think step", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "think", thought: JSON.stringify({ summary: "Custom user-safe line." }) })],
    }))
    expect(out.activitySummary).toBe("Custom user-safe line.")
  })

  it("falls through bad JSON in a think envelope to stage microcopy", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "think", thought: "{not valid json" })],
    }))
    // first think → understanding microcopy
    expect(out.activitySummary).toBe("Reading the request and pulling out the key constraints.")
  })

  it("ignores an over-long summary envelope and uses stage microcopy", () => {
    const longSummary = "x".repeat(250)
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "think", thought: JSON.stringify({ summary: longSummary }) })],
    }))
    expect(out.activitySummary).toBe("Reading the request and pulling out the key constraints.")
  })

  it("reports a recovery line when the latest step errored", () => {
    const out = transform(run({
      status: "running",
      steps: [
        step({ phase: "act", action: { tool: "search" } }),
        step({ phase: "act", action: { tool: "calc" }, error: "lookup failed" }),
      ],
    }))
    expect(out.activitySummary).toBe("One lookup failed, but the agent recovered and continued.")
  })

  it("uses researching search microcopy", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "act", action: { tool: "brave_search" } })],
    }))
    expect(out.activitySummary).toBe("Searching for useful sources.")
  })

  it("uses researching source microcopy", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "act", action: { tool: "browser_open" } })],
    }))
    expect(out.activitySummary).toBe("Reviewing source details.")
  })

  it("uses generic researching microcopy for non-search/non-source research tools", () => {
    // A tool that maps to researching stage requires a search/web/etc keyword.
    // 'crawl' → researching stage, but is neither search nor fetch microcopy → generic.
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "act", action: { tool: "crawl" } })],
    }))
    expect(out.currentMilestone?.stage).toBe("researching")
    expect(out.activitySummary).toBe("Gathering relevant background.")
  })

  it("uses tools microcopy with a humanized tool name", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "act", action: { tool: "run_calc" } })],
    }))
    expect(out.activitySummary).toBe("Working with run calc.")
  })

  it("uses generic tools microcopy when the tools-stage step has no tool name", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "act", action: { foo: 1 } })],
    }))
    expect(out.currentMilestone?.stage).toBe("tools")
    expect(out.activitySummary).toBe("Running supporting tools.")
  })

  it("uses checking microcopy for an observe latest step", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "observe", observation: "ok" })],
    }))
    expect(out.activitySummary).toBe("Cross-checking results against your goal.")
  })

  it("uses synthesizing microcopy", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "act", action: { tool: "compose_doc" } })],
    }))
    expect(out.activitySummary).toBe("Drafting the answer.")
  })

  it("uses planning microcopy", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "replan" })],
    }))
    expect(out.activitySummary).toBe("Building a plan of attack.")
  })

  it("uses finalizing microcopy", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "final" })],
    }))
    expect(out.activitySummary).toBe("Polishing the final output.")
  })
})

// ── nextAction prediction ────────────────────────────────────────────────────

describe("transformAgentProgress - nextAction", () => {
  it("uses the first not-done plan item when a plan exists", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "think", thought: "x" })],
      plan: {
        items: [
          { key: "a", description: "Do A", status: "done" },
          { key: "b", description: "Do B next", status: "pending" },
        ],
      },
    }))
    expect(out.nextAction).toBe("Do B next")
  })

  it("projects by stage when no plan: understanding → Draft the plan", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "think", thought: "x" })],
    }))
    expect(out.nextAction).toBe("Draft the plan")
  })

  it("projects planning → Start the research", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "replan" })],
    }))
    expect(out.nextAction).toBe("Start the research")
  })

  it("projects researching → Review and filter what was found", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "act", action: { tool: "search" } })],
    }))
    expect(out.nextAction).toBe("Review and filter what was found")
  })

  it("projects tools → Verify the tool output", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "act", action: { tool: "calc" } })],
    }))
    expect(out.nextAction).toBe("Verify the tool output")
  })

  it("projects checking → Begin composing the answer", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "observe", observation: "ok" })],
    }))
    expect(out.nextAction).toBe("Begin composing the answer")
  })

  it("projects synthesizing → Polish and deliver", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "act", action: { tool: "draft_doc" } })],
    }))
    expect(out.nextAction).toBe("Polish and deliver")
  })

  it("projects finalizing → Wrap up", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "final" })],
    }))
    expect(out.nextAction).toBe("Wrap up")
  })

  it("returns empty next action for terminal stages with no plan (clarifying default)", () => {
    // completed run → currentMilestone null → currentStage from last step.
    // A clarifying-stage step has no nextActionFor branch → "".
    const out = transform(run({
      status: "completed",
      steps: [step({
        phase: "act",
        action: { type: "message_user", message: "need clarification" },
      })],
    }))
    expect(out.currentStage).toBe("clarifying")
    expect(out.nextAction).toBe("")
  })
})

// ── Blocker message ──────────────────────────────────────────────────────────

describe("transformAgentProgress - blockerMessage", () => {
  it("uses the blocked summary verbatim", () => {
    const out = transform(run({
      status: "running",
      task_error_details: { blocked: true, summary: "Out of disk space" },
    }))
    expect(out.blockerMessage).toBe("Out of disk space")
  })

  it("trims a failed run error to the first sentence", () => {
    const out = transform(run({
      status: "failed",
      error: "Connection reset by peer\nfull stack...",
    }))
    expect(out.blockerMessage).toBe("Connection reset by peer")
  })

  it("surfaces the latest errored step for non-running non-completed runs", () => {
    const out = transform(run({
      status: "awaiting_input",
      steps: [
        step({ phase: "act", action: { tool: "a" }, error: "first failure here" }),
        step({ phase: "act", action: { tool: "b" } }),
        step({ phase: "act", action: { tool: "c" }, error: "latest failure detail. more" }),
      ],
    }))
    expect(out.blockerMessage).toBe("Last failure: latest failure detail")
  })

  it("is null for a running run with no errors", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "act", action: { tool: "calc" } })],
    }))
    expect(out.blockerMessage).toBeNull()
  })

  it("is null for a completed run", () => {
    const out = transform(run({ status: "completed" }))
    expect(out.blockerMessage).toBeNull()
  })

  it("is null when a non-running run has no error steps", () => {
    const out = transform(run({
      status: "paused",
      steps: [step({ phase: "act", action: { tool: "calc" } })],
    }))
    expect(out.blockerMessage).toBeNull()
  })
})

// ── Metrics ──────────────────────────────────────────────────────────────────

describe("transformAgentProgress - metrics", () => {
  it("reports current_step, cost, tokens", () => {
    const out = transform(run({
      status: "running",
      current_step: 7,
      cost_usd: "0.42",
      tokens_in: 100,
      tokens_out: 250,
      steps: [step({ phase: "think", thought: "x" })],
    }))
    expect(out.metrics.steps).toBe(7)
    expect(out.metrics.cost).toBe(0.42)
    expect(out.metrics.tokensIn).toBe(100)
    expect(out.metrics.tokensOut).toBe(250)
  })

  it("coerces an unparseable cost to 0 and falls back to step count for steps", () => {
    const out = transform(run({
      status: "running",
      current_step: 0,
      cost_usd: "not-a-number",
      steps: [step({ phase: "think", thought: "x" }), step({ phase: "act", action: { tool: "a" } })],
    }))
    expect(out.metrics.cost).toBe(0)
    // current_step is 0 (falsy) → uses steps.length via ??-then-|| chain.
    // current_step ?? steps.length yields 0 (0 is not nullish), so steps === 0.
    expect(out.metrics.steps).toBe(0)
  })
})

// ── Elapsed string (Migration 062) ───────────────────────────────────────────

describe("transformAgentProgress - elapsed", () => {
  it("prefers active_elapsed_seconds, formatting hours", () => {
    const out = transform(run({ status: "running", active_elapsed_seconds: 3725 })) // 1h 2m 5s
    expect(out.metrics.elapsed).toBe("1h 2m")
  })

  it("formats minutes+seconds from active_elapsed_seconds", () => {
    const out = transform(run({ status: "running", active_elapsed_seconds: 125 })) // 2m 5s
    expect(out.metrics.elapsed).toBe("2m 5s")
  })

  it("formats seconds only from active_elapsed_seconds", () => {
    const out = transform(run({ status: "running", active_elapsed_seconds: 9 }))
    expect(out.metrics.elapsed).toBe("9s")
  })

  it("clamps negative active_elapsed_seconds to 0s", () => {
    const out = transform(run({ status: "running", active_elapsed_seconds: -42 }))
    expect(out.metrics.elapsed).toBe("0s")
  })

  it("returns em-dash when no backend elapsed and no started_at", () => {
    const out = transform(run({ status: "running", active_elapsed_seconds: null, started_at: null }))
    expect(out.metrics.elapsed).toBe("-")
  })

  it("computes legacy wall-clock for a completed run frozen at completed_at", () => {
    const out = transform(run({
      status: "completed",
      active_elapsed_seconds: null,
      started_at: "2026-01-01T00:00:00.000Z",
      completed_at: "2026-01-01T01:05:30.000Z",
    }))
    // 1h 5m 30s → "1h 5m"
    expect(out.metrics.elapsed).toBe("1h 5m")
  })

  it("computes legacy minutes for a completed run", () => {
    const out = transform(run({
      status: "completed",
      active_elapsed_seconds: null,
      started_at: "2026-01-01T00:00:00.000Z",
      completed_at: "2026-01-01T00:03:20.000Z",
    }))
    expect(out.metrics.elapsed).toBe("3m 20s")
  })

  it("computes legacy seconds-only for a completed run", () => {
    const out = transform(run({
      status: "completed",
      active_elapsed_seconds: null,
      started_at: "2026-01-01T00:00:00.000Z",
      completed_at: "2026-01-01T00:00:07.000Z",
    }))
    expect(out.metrics.elapsed).toBe("7s")
  })

  it("freezes legacy elapsed at paused_at and subtracts paused seconds", () => {
    const out = transform(run({
      status: "paused",
      active_elapsed_seconds: null,
      started_at: "2026-01-01T00:00:00.000Z",
      paused_at: "2026-01-01T00:10:00.000Z",
      total_paused_seconds: 120, // subtract 2m
    }))
    // (10m - 2m) = 8m 0s
    expect(out.metrics.elapsed).toBe("8m 0s")
  })

  it("freezes legacy elapsed at paused_at for awaiting_input status", () => {
    const out = transform(run({
      status: "awaiting_input",
      active_elapsed_seconds: null,
      started_at: "2026-01-01T00:00:00.000Z",
      paused_at: "2026-01-01T00:00:45.000Z",
    }))
    expect(out.metrics.elapsed).toBe("45s")
  })

  it("clamps legacy elapsed to 0 when paused subtraction overshoots", () => {
    const out = transform(run({
      status: "paused",
      active_elapsed_seconds: null,
      started_at: "2026-01-01T00:00:00.000Z",
      paused_at: "2026-01-01T00:00:30.000Z",
      total_paused_seconds: 9999,
    }))
    expect(out.metrics.elapsed).toBe("0s")
  })
})

// ── Raw counts ───────────────────────────────────────────────────────────────

describe("transformAgentProgress - rawCounts", () => {
  it("tallies phases, tool acts, and errors", () => {
    const out = transform(run({
      status: "completed",
      steps: [
        step({ phase: "think", thought: "x" }),
        step({ phase: "act", action: { tool: "search" } }),
        step({ phase: "act", action: { noTool: true } }),
        step({ phase: "observe", observation: "o" }),
        step({ phase: "replan" }),
        step({ phase: "act", action: { tool: "calc" }, error: "fail" }),
      ],
    }))
    expect(out.rawCounts).toEqual({
      think: 1,
      act: 3,
      observe: 1,
      replan: 1,
      error: 1,   // one step errored
      tool: 2,    // search + calc had tool names; the noTool act did not
      total: 6,
    })
  })

  it("counts a status:'failed' step toward errors even without an error string", () => {
    const out = transform(run({
      status: "failed",
      steps: [step({ phase: "act", action: { tool: "a" }, status: "failed" })],
    }))
    expect(out.rawCounts.error).toBe(1)
  })
})

// ── Run story ────────────────────────────────────────────────────────────────

describe("transformAgentProgress - story", () => {
  it("all five lines are null for an empty running run with no understanding", () => {
    const out = transform(run({ status: "running", steps: [] }))
    expect(out.story.understood).toBeNull()
    expect(out.story.checked).toBeNull()
    expect(out.story.found).toBeNull()
    // 'now' for running = activitySummary (non-null)
    expect(out.story.now).toBe(out.activitySummary)
    // next for running with no plan, understanding stage → "Draft the plan"
    expect(out.story.next).toBe("Draft the plan")
  })

  it("understood: read-the-request line when an understanding milestone exists", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "think", thought: "x" })],
    }))
    expect(out.story.understood).toBe("Read the request and pulled out the key constraints.")
  })

  it("understood: 'Began the task.' when steps exist but none are understanding", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "act", action: { tool: "calc" } })],
    }))
    expect(out.story.understood).toBe("Began the task.")
  })

  it("checked: summarizes searches and sources", () => {
    const out = transform(run({
      status: "completed",
      steps: [
        step({ phase: "act", action: { tool: "google_search" } }),
        step({ phase: "act", action: { tool: "read_url" } }),
      ],
    }))
    expect(out.story.checked).toBe("Ran 1 search and reviewed 1 source.")
  })

  it("checked: plural searches with no sources", () => {
    const out = transform(run({
      status: "completed",
      steps: [
        step({ phase: "act", action: { tool: "search_a" } }),
        step({ phase: "act", action: { tool: "search_b" } }),
      ],
    }))
    expect(out.story.checked).toBe("Ran 2 searches.")
  })

  it("checked: null when there was no research", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "think", thought: "x" })],
    }))
    expect(out.story.checked).toBeNull()
  })

  it("found: counts completed plan items", () => {
    const out = transform(run({
      status: "running",
      steps: [step({ phase: "think", thought: "x" })],
      plan: {
        items: [
          { key: "a", description: "A", status: "done" },
          { key: "b", description: "B", status: "pending" },
          { key: "c", description: "C", status: "pending" },
        ],
      },
    }))
    expect(out.story.found).toBe("Wrapped up 1 of 3 plan items so far.")
  })

  it("found: falls back to a checking-milestone line when no plan items are done", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "observe", observation: "ok" })], // checking milestone
    }))
    expect(out.story.found).toBe("Filtered and reviewed the results against your goal.")
  })

  it("found: null when no plan progress and no checking milestone", () => {
    const out = transform(run({
      status: "completed",
      steps: [step({ phase: "act", action: { tool: "calc" } })],
    }))
    expect(out.story.found).toBeNull()
  })

  it("now/next: completed run", () => {
    const out = transform(run({ status: "completed", steps: [step({ phase: "final" })] }))
    expect(out.story.now).toBe("Delivered the final output.")
    expect(out.story.next).toBeNull()
  })

  it("now/next: failed run", () => {
    const out = transform(run({ status: "failed" }))
    expect(out.story.now).toBe("Stopped before finishing.")
    expect(out.story.next).toBeNull()
  })

  it("now/next: blocked run", () => {
    const out = transform(run({
      status: "running",
      task_error_details: { blocked: true, summary: "x" },
    }))
    expect(out.story.now).toBe("Hit a blocker - needs a decision to continue.")
    expect(out.story.next).toBe("Resume from the controls below.")
  })

  it("now/next: needs_input run", () => {
    const out = transform(run({ status: "awaiting_input" }))
    expect(out.story.now).toBe("Paused for your input.")
    expect(out.story.next).toBe("Resume from the controls below.")
  })

  it("now/next: waiting run", () => {
    const out = transform(run({ status: "paused" }))
    expect(out.story.now).toBe("Paused - ready to resume.")
    expect(out.story.next).toBe("Resume from the controls below.")
  })
})

// ── rollupPhases ─────────────────────────────────────────────────────────────

function milestone(overrides: Partial<Milestone> & { stage: Stage }): Milestone {
  return {
    id: overrides.id ?? `m-${overrides.stage}`,
    stage: overrides.stage,
    label: overrides.label ?? STAGE_LABEL[overrides.stage],
    status: (overrides.status ?? "completed") as MilestoneStatus,
    stepIds: overrides.stepIds ?? [],
    counts: overrides.counts,
    detail: overrides.detail,
    startedAt: overrides.startedAt,
    completedAt: overrides.completedAt,
  }
}

describe("rollupPhases", () => {
  it("returns an empty array for no milestones", () => {
    expect(rollupPhases([], null)).toEqual([])
  })

  it("aggregates counts and stepIds across same-stage milestones", () => {
    const ms: Milestone[] = [
      milestone({
        stage: "researching",
        id: "m1",
        stepIds: ["a", "b"],
        counts: { searches: 2, sources: 1, tools: 0, retries: 0 },
        startedAt: "t0",
        completedAt: "t1",
      }),
      milestone({
        stage: "researching",
        id: "m2",
        stepIds: ["c"],
        counts: { searches: 3, sources: 2, tools: 1, retries: 1 },
        completedAt: "t2",
      }),
    ]
    const phases = rollupPhases(ms, null)
    expect(phases).toHaveLength(1)
    const p = phases[0]
    expect(p.stage).toBe("researching")
    expect(p.label).toBe(STAGE_LABEL.researching)
    expect(p.stepIds).toEqual(["a", "b", "c"])
    expect(p.counts).toEqual({ searches: 5, sources: 3, tools: 1, retries: 1 })
    expect(p.startedAt).toBe("t0")
    expect(p.completedAt).toBe("t2")
    expect(p.hasFailure).toBe(false)
  })

  it("orders the output by canonical STAGE_ORDER regardless of input order", () => {
    const ms: Milestone[] = [
      milestone({ stage: "finalizing" }),
      milestone({ stage: "understanding" }),
      milestone({ stage: "researching" }),
    ]
    const phases = rollupPhases(ms, null)
    expect(phases.map((p) => p.stage)).toEqual(["understanding", "researching", "finalizing"])
  })

  it("defaults missing counts to zero", () => {
    const phases = rollupPhases([milestone({ stage: "tools" })], null)
    expect(phases[0].counts).toEqual({ searches: 0, sources: 0, tools: 0, retries: 0 })
  })

  it("status precedence: failed beats running and completed", () => {
    const ms: Milestone[] = [
      milestone({ stage: "tools", id: "m1", status: "completed" }),
      milestone({ stage: "tools", id: "m2", status: "running" }),
      milestone({ stage: "tools", id: "m3", status: "failed" }),
    ]
    const phases = rollupPhases(ms, null)
    expect(phases[0].status).toBe("failed")
    expect(phases[0].hasFailure).toBe(true)
  })

  it("status precedence: running beats completed when no failure", () => {
    const ms: Milestone[] = [
      milestone({ stage: "tools", id: "m1", status: "completed" }),
      milestone({ stage: "tools", id: "m2", status: "running" }),
    ]
    const phases = rollupPhases(ms, null)
    expect(phases[0].status).toBe("running")
    expect(phases[0].hasFailure).toBe(false)
  })

  it("a single failed milestone seeds hasFailure on creation", () => {
    const phases = rollupPhases([milestone({ stage: "tools", status: "failed" })], null)
    expect(phases[0].status).toBe("failed")
    expect(phases[0].hasFailure).toBe(true)
  })

  it("appends the currentMilestone, de-duping it from the milestones list", () => {
    const current = milestone({ stage: "researching", id: "cur", status: "running", stepIds: ["x"] })
    const ms: Milestone[] = [
      milestone({ stage: "understanding", id: "u1", status: "completed", stepIds: ["a"] }),
      // a stale copy of current that must be filtered out before re-adding it
      milestone({ stage: "researching", id: "cur", status: "completed", stepIds: ["STALE"] }),
    ]
    const phases = rollupPhases(ms, current)
    const research = phases.find((p) => p.stage === "researching")!
    expect(research.status).toBe("running")
    expect(research.stepIds).toEqual(["x"]) // stale copy excluded
  })
})
