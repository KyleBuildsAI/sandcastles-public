/**
 * Coverage suite for lib/agent-subagents - the Kanban sub-agent
 * derivation. The module is pure (no I/O, no React, no module deps),
 * so every branch is exercised directly through the exported
 * deriveSubAgents; the internal inferRole + dependsOnFor + status
 * logic are covered transitively via crafted plan items.
 * Vitest, jsdom environment (config default), no mocks required.
 */
import { describe, it, expect } from "vitest"
import { deriveSubAgents, KANBAN_COLUMNS } from "../agent-subagents"
import type { SubAgent, SubAgentRole, SubAgentStatus } from "../agent-subagents"

// ---- helpers -------------------------------------------------------

type RawPlanItem = {
  key: string
  description: string
  status: string
  result?: string
  depends_on?: string[]
}
type RawStep = {
  id: string
  phase: string
  action: unknown
  status: string
}

type Opts = {
  planItems: RawPlanItem[]
  steps: RawStep[]
  runStatus: string
  blockerMessage: string | null
  currentPlanItemKey: string | null
}

// Default opts builder - keeps each test focused on the field it cares
// about. `partial` overrides win.
function call(partial: Partial<Opts>): SubAgent[] {
  const base: Opts = {
    planItems: [],
    steps: [],
    runStatus: "running",
    blockerMessage: null,
    currentPlanItemKey: null,
  }
  return deriveSubAgents({ ...base, ...partial })
}

function item(over: Partial<RawPlanItem> & { key: string; description: string }): RawPlanItem {
  return { status: "todo", ...over }
}

// ---- inferRole (via deriveSubAgents output) ------------------------

describe("inferRole - keyword → role mapping", () => {
  function roleFor(description: string): SubAgentRole {
    const [a] = call({ planItems: [item({ key: "k", description })] })
    return a.role
  }

  it("matches researcher keywords", () => {
    expect(roleFor("Research the market")).toBe("researcher")
    expect(roleFor("search for sources")).toBe("researcher")
    expect(roleFor("gather requirements")).toBe("researcher")
    expect(roleFor("find the best option")).toBe("researcher")
    expect(roleFor("discover patterns")).toBe("researcher")
    expect(roleFor("investigate the bug")).toBe("researcher")
    expect(roleFor("look up the docs")).toBe("researcher")
    expect(roleFor("survey the field")).toBe("researcher")
  })

  it("matches evaluator keywords", () => {
    expect(roleFor("evaluate the candidates")).toBe("evaluator")
    expect(roleFor("compare the options")).toBe("evaluator")
    expect(roleFor("assess the impact")).toBe("evaluator")
    expect(roleFor("analyze the data")).toBe("evaluator")
    expect(roleFor("score each entry")).toBe("evaluator")
    expect(roleFor("rank the results")).toBe("evaluator")
    expect(roleFor("judge the merits")).toBe("evaluator")
    expect(roleFor("prioritize the backlog")).toBe("evaluator")
  })

  it("matches fact_checker keywords", () => {
    expect(roleFor("verify the figures")).toBe("fact_checker")
    expect(roleFor("confirm the totals")).toBe("fact_checker")
    expect(roleFor("fact-check the claims")).toBe("fact_checker")
    expect(roleFor("fact check the claims")).toBe("fact_checker")
    expect(roleFor("factcheck the claims")).toBe("fact_checker")
    expect(roleFor("validate the schema")).toBe("fact_checker")
    expect(roleFor("cross-check the numbers")).toBe("fact_checker")
    expect(roleFor("double-check the math")).toBe("fact_checker")
  })

  it("matches synthesizer keywords", () => {
    // NB: the pattern is `\bsynthes\b`, so the standalone token
    // "synthes" matches but "synthesize"/"synthesis" do NOT (no word
    // boundary before the trailing letters).
    expect(roleFor("run a synthes pass")).toBe("synthesizer")
    expect(roleFor("summarize the document")).toBe("synthesizer")
    expect(roleFor("summarise the report")).toBe("synthesizer") // British spelling branch
    expect(roleFor("combine the inputs")).toBe("synthesizer")
    expect(roleFor("merge the branches")).toBe("synthesizer")
    expect(roleFor("consolidate the notes")).toBe("synthesizer")
    expect(roleFor("unify the format")).toBe("synthesizer")
    expect(roleFor("aggregate the totals")).toBe("synthesizer")
    expect(roleFor("draft the email")).toBe("synthesizer")
    expect(roleFor("write the summary")).toBe("synthesizer")
    expect(roleFor("compose the message")).toBe("synthesizer")
    expect(roleFor("generate the artifact")).toBe("synthesizer")
    expect(roleFor("produce the deliverable")).toBe("synthesizer")
    expect(roleFor("deliver the package")).toBe("synthesizer")
    expect(roleFor("report on status")).toBe("synthesizer")
  })

  it("matches browser keywords", () => {
    expect(roleFor("browse the site")).toBe("browser")
    expect(roleFor("fetch the json")).toBe("browser")
    expect(roleFor("scrape the listing")).toBe("browser")
    expect(roleFor("crawl the domain")).toBe("browser")
    expect(roleFor("read url for details")).toBe("browser")
    expect(roleFor("open page in tab")).toBe("browser")
    expect(roleFor("visit the homepage")).toBe("browser")
  })

  it("matches tool_operator keywords", () => {
    expect(roleFor("call the endpoint")).toBe("tool_operator")
    expect(roleFor("invoke the lambda")).toBe("tool_operator")
    expect(roleFor("run tool now")).toBe("tool_operator")
    expect(roleFor("execute the script")).toBe("tool_operator")
    expect(roleFor("trigger the webhook")).toBe("tool_operator")
    expect(roleFor("hit the api")).toBe("tool_operator")
    expect(roleFor("tool-call the helper")).toBe("tool_operator")
  })

  it("falls back to generalist when nothing matches", () => {
    expect(roleFor("Make a sandwich")).toBe("generalist")
    expect(roleFor("Ponder existence")).toBe("generalist")
    expect(roleFor("")).toBe("generalist")
  })

  it("earlier patterns win on ties (researcher beats evaluator)", () => {
    // "research" (researcher) AND "analyze" (evaluator) both present;
    // researcher is checked first so it wins.
    expect(roleFor("research and analyze the field")).toBe("researcher")
  })

  it("fact_checker is checked before synthesizer", () => {
    // "verify" (fact_checker) AND "summarize" (synthesizer) both
    // present; fact_checker's pattern runs first.
    expect(roleFor("verify and summarize the totals")).toBe("fact_checker")
  })
})

// ---- deriveSubAgents: empty + basic shape --------------------------

describe("deriveSubAgents - empty + basic shape", () => {
  it("returns [] for an empty plan", () => {
    expect(call({ planItems: [] })).toEqual([])
  })

  it("emits one SubAgent per plan item, preserving order + index", () => {
    const out = call({
      planItems: [
        item({ key: "a", description: "do a" }),
        item({ key: "b", description: "do b" }),
        item({ key: "c", description: "do c" }),
      ],
    })
    expect(out).toHaveLength(3)
    expect(out.map((s) => s.id)).toEqual(["a", "b", "c"])
    expect(out.map((s) => s.index)).toEqual([0, 1, 2])
  })

  it("fills the full SubAgent shape with sensible defaults", () => {
    const [a] = call({ planItems: [item({ key: "a", description: "do a thing" })] })
    expect(a.id).toBe("a")
    expect(a.objective).toBe("do a thing")
    expect(a.title).toBe("do a thing")
    expect(a.dependsOn).toEqual([])
    expect(a.summary).toBeNull()
    expect(a.blocker).toBeNull()
    expect(a.stepIds).toEqual([])
  })
})

// ---- title truncation ----------------------------------------------

describe("deriveSubAgents - title truncation", () => {
  it("keeps short descriptions verbatim (no ellipsis)", () => {
    const [a] = call({ planItems: [item({ key: "a", description: "short" })] })
    expect(a.title).toBe("short")
  })

  it("truncates to 60 chars and appends an ellipsis when longer", () => {
    const long = "x".repeat(75)
    const [a] = call({ planItems: [item({ key: "a", description: long })] })
    expect(a.title).toBe("x".repeat(60) + "…")
    expect(a.objective).toBe(long)
  })

  it("trims whitespace from the sliced title before the ellipsis", () => {
    // 58 visible chars + trailing spaces pushing past 60 → slice cuts
    // mid-space, trim removes it, then ellipsis appended.
    const desc = "y".repeat(58) + "      tail"
    const [a] = call({ planItems: [item({ key: "a", description: desc })] })
    expect(a.title).toBe("y".repeat(58) + "…")
  })

  it("does not append ellipsis at exactly 60 chars", () => {
    const exact = "z".repeat(60)
    const [a] = call({ planItems: [item({ key: "a", description: exact })] })
    expect(a.title).toBe(exact)
  })
})

// ---- summary truncation --------------------------------------------

describe("deriveSubAgents - summary", () => {
  it("is null when the item has no result", () => {
    const [a] = call({ planItems: [item({ key: "a", description: "d" })] })
    expect(a.summary).toBeNull()
  })

  it("passes a short result through, trimmed", () => {
    const [a] = call({
      planItems: [item({ key: "a", description: "d", result: "  all good  " })],
    })
    expect(a.summary).toBe("all good")
  })

  it("truncates a long result to 240 chars", () => {
    const big = "r".repeat(300)
    const [a] = call({
      planItems: [item({ key: "a", description: "d", result: big })],
    })
    expect(a.summary).toBe("r".repeat(240))
    expect(a.summary?.length).toBe(240)
  })

  it("treats an empty-string result as no summary (falsy)", () => {
    const [a] = call({
      planItems: [item({ key: "a", description: "d", result: "" })],
    })
    expect(a.summary).toBeNull()
  })
})

// ---- step grouping --------------------------------------------------

describe("deriveSubAgents - step grouping (stepsByItem)", () => {
  it("collects step ids whose action.plan_item matches the item key", () => {
    const out = call({
      planItems: [
        item({ key: "a", description: "do a" }),
        item({ key: "b", description: "do b" }),
      ],
      steps: [
        { id: "s1", phase: "p", status: "done", action: { plan_item: "a" } },
        { id: "s2", phase: "p", status: "done", action: { plan_item: "a" } },
        { id: "s3", phase: "p", status: "done", action: { plan_item: "b" } },
      ],
    })
    expect(out[0].stepIds).toEqual(["s1", "s2"])
    expect(out[1].stepIds).toEqual(["s3"])
  })

  it("ignores steps whose action.plan_item is not a string", () => {
    const out = call({
      planItems: [item({ key: "a", description: "do a" })],
      steps: [
        { id: "n1", phase: "p", status: "done", action: { plan_item: 42 } },
        { id: "n2", phase: "p", status: "done", action: { plan_item: null } },
        { id: "n3", phase: "p", status: "done", action: {} },
        { id: "n4", phase: "p", status: "done", action: null },
        { id: "n5", phase: "p", status: "done", action: undefined },
        { id: "ok", phase: "p", status: "done", action: { plan_item: "a" } },
      ],
    })
    expect(out[0].stepIds).toEqual(["ok"])
  })
})

// ---- status derivation ---------------------------------------------

describe("deriveSubAgents - status derivation", () => {
  it("done: item.status === 'done' (wins over everything)", () => {
    const out = call({
      // even when it's the current item in an awaiting_input run, done wins
      planItems: [item({ key: "a", description: "d", status: "done" })],
      runStatus: "awaiting_input",
      currentPlanItemKey: "a",
      steps: [{ id: "s", phase: "p", status: "done", action: { plan_item: "a" } }],
    })
    expect(out[0].status).toBe("done")
    expect(out[0].blocker).toBeNull()
  })

  it("waiting: current item while run is awaiting_input", () => {
    const out = call({
      planItems: [item({ key: "a", description: "d", status: "in_progress" })],
      runStatus: "awaiting_input",
      currentPlanItemKey: "a",
      blockerMessage: "need approval",
    })
    expect(out[0].status).toBe("waiting")
    expect(out[0].blocker).toBe("need approval")
  })

  it("waiting: current item while run is paused", () => {
    const out = call({
      planItems: [item({ key: "a", description: "d" })],
      runStatus: "paused",
      currentPlanItemKey: "a",
      blockerMessage: "paused by user",
    })
    expect(out[0].status).toBe("waiting")
    expect(out[0].blocker).toBe("paused by user")
  })

  it("waiting blocker is null when blockerMessage is null", () => {
    const out = call({
      planItems: [item({ key: "a", description: "d" })],
      runStatus: "awaiting_input",
      currentPlanItemKey: "a",
      blockerMessage: null,
    })
    expect(out[0].status).toBe("waiting")
    expect(out[0].blocker).toBeNull()
  })

  it("not waiting when run is awaiting_input but item is NOT current", () => {
    const out = call({
      planItems: [
        item({ key: "a", description: "d", status: "in_progress" }),
        item({ key: "b", description: "d2" }),
      ],
      runStatus: "awaiting_input",
      currentPlanItemKey: "b", // b is current, a is not
    })
    // a is NOT current → isWaiting false → its in_progress status makes
    // it "running" (not "waiting"); b IS current in an awaiting_input
    // run → "waiting".
    expect(out[0].status).toBe("running")
    expect(out[1].status).toBe("waiting")
  })

  it("running: item.status === 'in_progress'", () => {
    const out = call({
      planItems: [item({ key: "a", description: "d", status: "in_progress" })],
    })
    expect(out[0].status).toBe("running")
  })

  it("running: item has steps even when status is todo", () => {
    const out = call({
      planItems: [
        item({ key: "a", description: "d", status: "done" }),
        item({ key: "b", description: "d2", status: "todo" }),
      ],
      steps: [{ id: "s", phase: "p", status: "done", action: { plan_item: "b" } }],
    })
    expect(out[1].status).toBe("running")
  })

  it("running: item is the current plan item (no steps, todo)", () => {
    const out = call({
      planItems: [
        item({ key: "a", description: "d", status: "done" }),
        item({ key: "b", description: "d2", status: "todo" }),
      ],
      runStatus: "running",
      currentPlanItemKey: "b",
    })
    expect(out[1].status).toBe("running")
  })

  it("ready: first item with no steps and not current", () => {
    const out = call({
      planItems: [item({ key: "a", description: "d", status: "todo" })],
      runStatus: "running",
      currentPlanItemKey: null,
    })
    expect(out[0].status).toBe("ready")
  })

  it("ready: a later item whose predecessor is done", () => {
    const out = call({
      planItems: [
        item({ key: "a", description: "d", status: "done" }),
        item({ key: "b", description: "d2", status: "todo" }),
      ],
      runStatus: "running",
      currentPlanItemKey: null,
    })
    expect(out[0].status).toBe("done")
    expect(out[1].status).toBe("ready")
  })

  it("planned: a later item whose predecessor is NOT done", () => {
    const out = call({
      planItems: [
        item({ key: "a", description: "d", status: "todo" }),
        item({ key: "b", description: "d2", status: "todo" }),
      ],
      runStatus: "running",
      currentPlanItemKey: null,
    })
    expect(out[0].status).toBe("ready")   // first item
    expect(out[1].status).toBe("planned") // predecessor not done
  })
})

// ---- dependency resolution -----------------------------------------

describe("deriveSubAgents - dependency resolution (dependsOnFor)", () => {
  it("explicit depends_on wins, filtered to existing keys", () => {
    const out = call({
      planItems: [
        item({ key: "a", description: "do a" }),
        item({ key: "b", description: "do b" }),
        item({
          key: "c",
          description: "do c",
          depends_on: ["a", "ghost", "b"], // 'ghost' is dropped
        }),
      ],
    })
    expect(out[2].dependsOn).toEqual(["a", "b"])
  })

  it("explicit depends_on filtered to empty falls through (no edge)", () => {
    // depends_on present but every entry is unknown → filter empties it.
    // Note: an all-unknown array still has length>0 so the explicit
    // branch is taken and returns the (empty) filtered result.
    const out = call({
      planItems: [
        item({ key: "a", description: "do a" }),
        item({ key: "b", description: "do b", depends_on: ["nope"] }),
      ],
    })
    expect(out[1].dependsOn).toEqual([])
  })

  it("first item never depends on anything", () => {
    const out = call({
      planItems: [
        item({ key: "a", description: "after the previous step" }), // keyword present but idx 0
      ],
    })
    expect(out[0].dependsOn).toEqual([])
  })

  it("sequential keyword 'after' chains to the previous item", () => {
    const out = call({
      planItems: [
        item({ key: "a", description: "do a" }),
        item({ key: "b", description: "after a is complete, do b" }),
      ],
    })
    expect(out[1].dependsOn).toEqual(["a"])
  })

  it("sequential keyword 'based on' chains to the previous item", () => {
    const out = call({
      planItems: [
        item({ key: "a", description: "do a" }),
        item({ key: "b", description: "based on findings, do b" }),
      ],
    })
    expect(out[1].dependsOn).toEqual(["a"])
  })

  it("sequential keyword 'using the results' chains to the previous item", () => {
    const out = call({
      planItems: [
        item({ key: "a", description: "do a" }),
        item({ key: "b", description: "using the results, do b" }),
      ],
    })
    expect(out[1].dependsOn).toEqual(["a"])
  })

  it("sequential keyword 'combine' chains to the previous item", () => {
    // (Note: the SEQUENTIAL list also has "synthes", but like the role
    // regex it needs a word boundary, so "synthesize" wouldn't match -
    // "combine" is an unambiguous trigger.)
    const out = call({
      planItems: [
        item({ key: "p1", description: "do the first thing" }),
        item({ key: "p2", description: "combine everything" }),
      ],
    })
    expect(out[1].dependsOn).toEqual(["p1"])
  })

  it("prev-key substring mention chains to the previous item", () => {
    const out = call({
      planItems: [
        item({ key: "step_1", description: "do the first thing" }),
        // no sequential keyword, but it names step_1 explicitly
        item({ key: "step_2", description: "redo step_1 cleanly" }),
      ],
    })
    expect(out[1].dependsOn).toEqual(["step_1"])
  })

  it("independent later item gets no dependency edge (parallel-ready)", () => {
    // Keys "p1"/"p2" so the prev key ("p1") is NOT an accidental
    // substring of the description (single-letter keys like "a" would
    // hit inside words like "rese[a]rch").
    const out = call({
      planItems: [
        item({ key: "p1", description: "research topic X" }),
        item({ key: "p2", description: "research topic Y" }), // no keyword, no key mention
      ],
    })
    expect(out[1].dependsOn).toEqual([])
  })

  it("does not chain on prev-key mention when prevKey is empty string", () => {
    // prevKey === "" makes the `prevKey && ...` guard fall through to []
    const out = call({
      planItems: [
        item({ key: "", description: "first" }),
        item({ key: "b", description: "an independent task" }),
      ],
    })
    expect(out[1].dependsOn).toEqual([])
  })

  it("uses item.description ?? '' guard without throwing", () => {
    // description coerced through ?? "" - supply an item with a
    // description that is technically present but empty for idx>0.
    const out = call({
      planItems: [
        item({ key: "a", description: "do a" }),
        item({ key: "b", description: "" }),
      ],
    })
    expect(out[1].dependsOn).toEqual([])
  })
})

// ---- KANBAN_COLUMNS -------------------------------------------------

describe("KANBAN_COLUMNS", () => {
  it("lists the five board columns in order", () => {
    expect(KANBAN_COLUMNS.map((c) => c.status)).toEqual([
      "planned",
      "ready",
      "running",
      "waiting",
      "done",
    ])
  })

  it("pairs each status with a human label", () => {
    const byStatus = Object.fromEntries(
      KANBAN_COLUMNS.map((c) => [c.status, c.label]),
    ) as Record<SubAgentStatus, string>
    expect(byStatus.planned).toBe("Planned")
    expect(byStatus.ready).toBe("Ready")
    expect(byStatus.running).toBe("Running")
    expect(byStatus.waiting).toBe("Waiting")
    expect(byStatus.done).toBe("Done")
  })

  it("every column status is a producible SubAgentStatus", () => {
    // Sanity: the union of statuses the board renders is exactly the
    // set deriveSubAgents can emit.
    const produced = new Set<SubAgentStatus>([
      "planned",
      "ready",
      "running",
      "waiting",
      "done",
    ])
    for (const col of KANBAN_COLUMNS) {
      expect(produced.has(col.status)).toBe(true)
    }
  })
})
