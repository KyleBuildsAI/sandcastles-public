/**
 * Unit tests for the workflow graph validator.
 *
 * validation.ts is a PURE LOGIC module - no React, no fetch, no I/O. Its
 * single export `validateGraph(nodes, edges)` walks the React-Flow node/edge
 * arrays and returns { errors, warnings, errorNodeIds }. It leans on two
 * sibling modules that are imported (NOT mocked here, since they're pure too):
 *   - node-specs.ts: specFor(type, subtype) + missingRequired(spec, data)
 *   - schedule.ts:   validateSchedule(schedule)
 *
 * So these are plain data-in / data-out assertions: we hand the validator
 * hand-built Node/Edge fixtures and assert which issues come back. We drive:
 *   - graph-level trigger/output presence (none / one / many)
 *   - the generic missingRequired walk (per node spec)
 *   - trigger schedule / webhook / inputs-builder friendly checks
 *   - output node format × kind compatibility + file-name + per-kind sources
 *   - condition branch wiring, loop cap, notify/image/conversation/wallet/memory
 *   - disconnected-node inbound/outbound checks (entry/exit exemptions)
 *   - {{var}} reference scanning + the private labelOf() helper
 *   - errorNodeIds aggregation
 *
 * The internal helper labelOf() and every conditional branch are exercised
 * through the single public surface. No render or provider wrapper is needed.
 */
import { describe, it, expect } from "vitest"
import type { Node, Edge } from "@xyflow/react"
import { validateGraph, type ValidationResult } from "../validation"

// ── Fixture builders ─────────────────────────────────────────────────────────
//
// React-Flow's Node carries layout fields (position, measured, etc.) the
// validator never reads. We build the minimal shape the walker touches
// (id, type, data) and cast at the boundary so we don't have to satisfy the
// full Node type for every fixture.

interface NodeInput {
  id: string
  type?: string
  data?: Record<string, unknown>
}

function node(input: NodeInput): Node {
  return {
    id: input.id,
    type: input.type,
    position: { x: 0, y: 0 },
    data: input.data ?? {},
  } as unknown as Node
}

let edgeCounter = 0
function edge(source: string, target: string, sourceHandle?: string): Edge {
  edgeCounter += 1
  return {
    id: `e${edgeCounter}`,
    source,
    target,
    ...(sourceHandle ? { sourceHandle } : {}),
  } as unknown as Edge
}

/** A fully-wired, valid manual trigger so we can isolate the node under test
 *  without tripping the "no trigger" / disconnected checks. */
function validTrigger(id = "trig"): Node {
  return node({ id, type: "trigger", data: { label: "Start", mode: "manual" } })
}

/** Convenience: collect just the messages from one severity bucket. */
function messages(issues: ValidationResult["errors"]): string[] {
  return issues.map((i) => i.message)
}

/** Does any issue in the bucket target this field key? */
function hasField(issues: ValidationResult["errors"], key: string): boolean {
  return issues.some((i) => i.fieldKey === key)
}

// ── Graph-level: trigger presence ─────────────────────────────────────────────

describe("validateGraph - trigger presence", () => {
  it("errors when there is no trigger node at all", () => {
    const res = validateGraph([], [])
    expect(res.errors.some((e) => e.message.includes("no Trigger node"))).toBe(true)
    // graph-scoped → nodeId null
    const triggerErr = res.errors.find((e) => e.message.includes("no Trigger node"))
    expect(triggerErr?.nodeId).toBeNull()
  })

  it("does not error about triggers when exactly one trigger exists", () => {
    const res = validateGraph([validTrigger()], [])
    expect(res.errors.some((e) => e.message.includes("no Trigger node"))).toBe(false)
  })

  it("warns when more than one trigger node exists", () => {
    const res = validateGraph(
      [validTrigger("t1"), validTrigger("t2"), validTrigger("t3")],
      [],
    )
    const warn = res.warnings.find((w) => w.message.includes("Trigger nodes"))
    expect(warn).toBeDefined()
    expect(warn?.message).toContain("3 Trigger nodes")
    expect(warn?.nodeId).toBeNull()
  })
})

// ── Graph-level: output presence ──────────────────────────────────────────────

describe("validateGraph - output presence", () => {
  it("warns when there is no output node", () => {
    const res = validateGraph([validTrigger()], [])
    expect(res.warnings.some((w) => w.message.includes("No Output node"))).toBe(true)
  })

  it("does not warn when an 'output' node is present", () => {
    const nodes = [
      validTrigger(),
      node({
        id: "out",
        type: "output",
        data: { label: "Out", output_kind: "run_result", file_name: "x" },
      }),
    ]
    const res = validateGraph(nodes, [edge("trig", "out")])
    expect(res.warnings.some((w) => w.message.includes("No Output node"))).toBe(false)
  })

  it("treats the canvas-only 'workflowOutput' alias as an output node", () => {
    const nodes = [
      validTrigger(),
      node({
        id: "out",
        type: "workflowOutput",
        data: { label: "Out", output_kind: "run_result" },
      }),
    ]
    const res = validateGraph(nodes, [edge("trig", "out")])
    expect(res.warnings.some((w) => w.message.includes("No Output node"))).toBe(false)
  })
})

// ── Generic missing-required walk ──────────────────────────────────────────────

describe("validateGraph - generic missingRequired walk", () => {
  it("flags a required field left empty on a spec'd node", () => {
    // assistant requires entitySlug + input; leave both empty.
    const nodes = [
      validTrigger(),
      node({ id: "a", type: "assistant", data: { label: "A" } }),
    ]
    const res = validateGraph(nodes, [edge("trig", "a"), edge("a", "trig")])
    // entitySlug + input both missing → two field-scoped errors on node 'a'.
    expect(hasField(res.errors, "entitySlug")).toBe(true)
    expect(hasField(res.errors, "input")).toBe(true)
    const msg = res.errors.find((e) => e.fieldKey === "entitySlug")?.message
    expect(msg).toContain("missing required")
    expect(msg).toContain("assistant")
  })

  it("includes the subtype in the missing-required message for subtyped nodes", () => {
    const nodes = [
      validTrigger(),
      node({ id: "m", type: "memory", data: { label: "M", subtype: "core-write" } }),
    ]
    const res = validateGraph(nodes, [edge("trig", "m"), edge("m", "trig")])
    const keyMiss = res.errors.find(
      (e) => e.nodeId === "m" && e.fieldKey === "key" && e.message.includes("missing required"),
    )
    expect(keyMiss?.message).toContain("memory:core-write")
  })

  it("skips nodes with no spec (specFor returns null)", () => {
    const nodes = [
      validTrigger(),
      node({ id: "ghost", type: "totally-unknown-type", data: { label: "?" } }),
    ]
    const res = validateGraph(nodes, [edge("trig", "ghost"), edge("ghost", "trig")])
    // No missing-required errors are attributed to the unspec'd node.
    expect(res.errors.some((e) => e.nodeId === "ghost" && e.message.includes("missing required"))).toBe(false)
  })
})

// ── Trigger: schedule mode ─────────────────────────────────────────────────────

describe("validateGraph - trigger schedule mode", () => {
  it("errors when schedule_builder is missing a start time", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: { label: "Start", mode: "schedule", schedule_builder: { repeat: "daily" } },
      }),
    ]
    const res = validateGraph(nodes, [])
    expect(messages(res.errors)).toContain("Choose a start time.")
  })

  it("errors when a weekly schedule has no days selected", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: {
          label: "Start",
          mode: "schedule",
          schedule_builder: { repeat: "weekly", start_time: "09:00", weekly_days: [] },
        },
      }),
    ]
    const res = validateGraph(nodes, [])
    expect(messages(res.errors)).toContain("Pick at least one day of the week.")
  })

  it("surfaces validateSchedule's error (e.g. malformed time)", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: {
          label: "Start",
          mode: "schedule",
          // start_time present (skips the 'Choose a start time' branch) but
          // not HH:MM → validateSchedule returns "Time must be HH:MM".
          schedule_builder: { repeat: "daily", start_time: "9am" },
        },
      }),
    ]
    const res = validateGraph(nodes, [])
    expect(messages(res.errors)).toContain("Time must be HH:MM")
  })

  it("does not raise schedule errors for a valid schedule_builder", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: {
          label: "Start",
          mode: "schedule",
          schedule_builder: { repeat: "daily", start_time: "09:30", timezone: "UTC" },
        },
      }),
    ]
    const res = validateGraph(nodes, [])
    expect(res.errors.some((e) => e.fieldKey === "schedule_builder")).toBe(false)
  })

  it("falls back to the raw `schedule` cron string when no builder is present", () => {
    const nodes = [
      node({ id: "trig", type: "trigger", data: { label: "Start", mode: "schedule" } }),
    ]
    const res = validateGraph(nodes, [])
    expect(res.errors.some((e) => e.message.includes("no time is configured"))).toBe(true)
  })

  it("accepts a non-empty raw `schedule` cron string with no builder", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: { label: "Start", mode: "schedule", schedule: "0 9 * * 1" },
      }),
    ]
    const res = validateGraph(nodes, [])
    expect(res.errors.some((e) => e.fieldKey === "schedule_builder")).toBe(false)
  })
})

// ── Trigger: webhook mode ──────────────────────────────────────────────────────

describe("validateGraph - trigger webhook mode", () => {
  it("rejects an illegal webhook path", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: { label: "Start", mode: "webhook", webhook_path: "bad path!!" },
      }),
    ]
    const res = validateGraph(nodes, [])
    expect(res.errors.some((e) => e.fieldKey === "webhook_path")).toBe(true)
  })

  it("accepts a clean webhook path", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: { label: "Start", mode: "webhook", webhook_path: "my-trigger/v1_path" },
      }),
    ]
    const res = validateGraph(nodes, [])
    expect(res.errors.some((e) => e.fieldKey === "webhook_path")).toBe(false)
  })

  it("does not run the path regex when the path is blank", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: { label: "Start", mode: "webhook", webhook_path: "   " },
      }),
    ]
    const res = validateGraph(nodes, [])
    // A blank webhook_path still trips the generic missing-required walk (the
    // field is required + visible in webhook mode), but the friendly path
    // regex check must NOT fire - that branch only runs for a non-empty path.
    expect(res.errors.some((e) => e.message.includes("can only contain letters"))).toBe(false)
  })
})

// ── Trigger: Workflow inputs builder ───────────────────────────────────────────

describe("validateGraph - trigger inputs builder", () => {
  it("errors on an input with a blank name", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: {
          label: "Start",
          mode: "manual",
          inputs: [{ name: "   ", type: "text", required: false }],
        },
      }),
    ]
    const res = validateGraph(nodes, [])
    expect(res.errors.some((e) => e.message.includes("has no name"))).toBe(true)
  })

  it("errors on an input name with illegal characters", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: {
          label: "Start",
          mode: "manual",
          inputs: [{ name: "9bad-name", type: "text", required: false }],
        },
      }),
    ]
    const res = validateGraph(nodes, [])
    expect(res.errors.some((e) => e.message.includes('"9bad-name"'))).toBe(true)
  })

  it("errors on duplicate input names", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: {
          label: "Start",
          mode: "manual",
          inputs: [
            { name: "city", type: "text", required: false },
            { name: "city", type: "text", required: false },
          ],
        },
      }),
    ]
    const res = validateGraph(nodes, [])
    expect(res.errors.some((e) => e.message.includes("Duplicate input name"))).toBe(true)
  })

  it("warns about a required input that has no example or default value", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: {
          label: "Start",
          mode: "manual",
          inputs: [{ name: "topic", type: "text", required: true }],
        },
      }),
    ]
    const res = validateGraph(nodes, [])
    expect(res.warnings.some((w) => w.message.includes("no example value"))).toBe(true)
  })

  it("accepts a well-formed required input that carries an example", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: {
          label: "Start",
          mode: "manual",
          inputs: [{ name: "topic", type: "text", required: true, example: "AI" }],
        },
      }),
    ]
    const res = validateGraph(nodes, [])
    expect(res.errors.some((e) => e.fieldKey === "inputs")).toBe(false)
    expect(res.warnings.some((w) => w.fieldKey === "inputs")).toBe(false)
  })

  it("ignores malformed input rows (non-object / non-string name)", () => {
    const nodes = [
      node({
        id: "trig",
        type: "trigger",
        data: {
          label: "Start",
          mode: "manual",
          inputs: [null, { name: 42 }, "not-an-object"],
        },
      }),
    ]
    const res = validateGraph(nodes, [])
    expect(res.errors.some((e) => e.fieldKey === "inputs")).toBe(false)
  })
})

// ── Output node: kind × format compatibility + filename ─────────────────────────

describe("validateGraph - output node format/filename", () => {
  function outputNode(data: Record<string, unknown>): Node[] {
    return [
      validTrigger(),
      node({ id: "out", type: "output", data: { label: "Out", ...data } }),
    ]
  }

  it("errors when no output_kind is chosen", () => {
    const res = validateGraph(outputNode({}), [edge("trig", "out")])
    expect(res.errors.some((e) => e.fieldKey === "output_kind")).toBe(true)
  })

  it("run_result kind skips format + filename checks entirely", () => {
    const res = validateGraph(outputNode({ output_kind: "run_result" }), [edge("trig", "out")])
    expect(res.errors.some((e) => e.nodeId === "out" && e.fieldKey === "format")).toBe(false)
    expect(res.errors.some((e) => e.nodeId === "out" && e.fieldKey === "file_name")).toBe(false)
  })

  it("errors when format is missing for a non-run_result kind", () => {
    const res = validateGraph(
      outputNode({ output_kind: "data", source_data: "{{a.rows}}" }),
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.fieldKey === "format")).toBe(true)
  })

  it("errors when the format does not belong to the chosen kind", () => {
    const res = validateGraph(
      outputNode({ output_kind: "data", format: "pdf", file_name: "f", source_data: "{{a.rows}}" }),
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.message.includes("doesn't match Output type"))).toBe(true)
  })

  it("errors when a non-run_result output has no file name", () => {
    const res = validateGraph(
      outputNode({ output_kind: "image", format: "png", source_data: "{{a.file}}" }),
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.fieldKey === "file_name")).toBe(true)
  })

  it("errors when the file name carries a wrong extension", () => {
    const res = validateGraph(
      outputNode({ output_kind: "image", format: "png", file_name: "pic.gif", source_data: "{{a.file}}" }),
      [edge("trig", "out")],
    )
    const fnErr = res.errors.find((e) => e.fieldKey === "file_name")
    expect(fnErr?.message).toContain("must end in (.png)")
  })

  it("accepts a file name with the matching extension", () => {
    const res = validateGraph(
      outputNode({ output_kind: "image", format: "png", file_name: "pic.png", source_data: "{{a.file}}" }),
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.nodeId === "out" && e.fieldKey === "file_name")).toBe(false)
  })

  it("accepts either .jpg or .jpeg when the format is jpg (special-case)", () => {
    const jpeg = validateGraph(
      outputNode({ output_kind: "image", format: "jpg", file_name: "photo.jpeg", source_data: "{{a.file}}" }),
      [edge("trig", "out")],
    )
    expect(jpeg.errors.some((e) => e.nodeId === "out" && e.fieldKey === "file_name")).toBe(false)

    const wrong = validateGraph(
      outputNode({ output_kind: "image", format: "jpg", file_name: "photo.png", source_data: "{{a.file}}" }),
      [edge("trig", "out")],
    )
    const err = wrong.errors.find((e) => e.fieldKey === "file_name")
    expect(err?.message).toContain("(.jpg or .jpeg)")
  })

  it("treats a file name with no extension as valid", () => {
    const res = validateGraph(
      outputNode({ output_kind: "image", format: "png", file_name: "no-extension-here", source_data: "{{a.file}}" }),
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.nodeId === "out" && e.fieldKey === "file_name")).toBe(false)
  })
})

// ── Output node: document source fields ─────────────────────────────────────────

describe("validateGraph - output document fields", () => {
  function doc(data: Record<string, unknown>): Node[] {
    return [
      validTrigger(),
      node({ id: "out", type: "output", data: { label: "Out", output_kind: "document", ...data } }),
    ]
  }

  it("requires a document title for DOCX/PDF", () => {
    const res = validateGraph(
      doc({ format: "pdf", file_name: "report", source_content: "{{a.text}}" }),
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.fieldKey === "document_title")).toBe(true)
  })

  it("does not require a title for a plain TXT document", () => {
    const res = validateGraph(
      doc({ format: "txt", file_name: "report", source_content: "{{a.text}}" }),
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.fieldKey === "document_title")).toBe(false)
  })

  it("requires source_content for any document", () => {
    const res = validateGraph(
      doc({ format: "txt", file_name: "report" }),
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.fieldKey === "source_content")).toBe(true)
  })
})

// ── Output node: data / spreadsheet fields ──────────────────────────────────────

describe("validateGraph - output data fields", () => {
  function dataOut(data: Record<string, unknown>): Node[] {
    return [
      validTrigger(),
      node({ id: "out", type: "output", data: { label: "Out", output_kind: "data", ...data } }),
    ]
  }

  it("requires a sheet name for XLSX", () => {
    const res = validateGraph(
      dataOut({ format: "xlsx", file_name: "data", source_data: "{{a.rows}}" }),
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.fieldKey === "sheet_name")).toBe(true)
  })

  it("rejects an over-long XLSX sheet name (>31 chars)", () => {
    const res = validateGraph(
      dataOut({
        format: "xlsx",
        file_name: "data",
        sheet_name: "x".repeat(40),
        source_data: "{{a.rows}}",
      }),
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.message.includes("31 characters or fewer"))).toBe(true)
  })

  it("requires source_data (tabular wording for CSV)", () => {
    const res = validateGraph(
      dataOut({ format: "csv", file_name: "data" }),
      [edge("trig", "out")],
    )
    // An empty required source-picker also trips the generic missing-required
    // walk, so we assert the friendly per-kind message is present among the
    // source_data errors rather than picking the first match.
    expect(messages(res.errors)).toContain("Choose table data for this spreadsheet.")
  })

  it("requires source_data (value wording for JSON)", () => {
    const res = validateGraph(
      dataOut({ format: "json", file_name: "data" }),
      [edge("trig", "out")],
    )
    expect(messages(res.errors)).toContain("Choose the source value to export.")
  })

  it("warns when source_data does not reference an upstream node", () => {
    const res = validateGraph(
      dataOut({ format: "csv", file_name: "data", source_data: "just some literal text" }),
      [edge("trig", "out")],
    )
    expect(res.warnings.some((w) => w.message.includes("should reference an upstream node"))).toBe(true)
  })

  it("does not warn when source_data starts with a JSON array literal", () => {
    const res = validateGraph(
      dataOut({ format: "csv", file_name: "data", source_data: "[1,2,3]" }),
      [edge("trig", "out")],
    )
    expect(res.warnings.some((w) => w.fieldKey === "source_data" && w.message.includes("should reference"))).toBe(false)
  })

  it("flags a column with a blank header and warns on a column with no source", () => {
    const res = validateGraph(
      dataOut({
        format: "csv",
        file_name: "data",
        source_data: "{{a.rows}}",
        columns: { "   ": "user.email", "Name": "" },
      }),
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.fieldKey === "columns" && e.message.includes("no header"))).toBe(true)
    expect(res.warnings.some((w) => w.fieldKey === "columns" && w.message.includes("no source field"))).toBe(true)
  })
})

// ── Output node: media + archive ────────────────────────────────────────────────

describe("validateGraph - output media + archive", () => {
  it("requires a media source for image/audio/video and tailors the noun", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "audio", format: "mp3", file_name: "clip" } }),
      ],
      [edge("trig", "out")],
    )
    // The friendly per-kind message rides alongside the generic
    // missing-required error, so we look for it among all messages.
    expect(res.errors.some((e) => e.message.includes("produces the audio"))).toBe(true)
  })

  it("warns when media source_data is not a {{var}} reference", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "video", format: "mp4", file_name: "clip", source_data: "literal" } }),
      ],
      [edge("trig", "out")],
    )
    expect(res.warnings.some((w) => w.fieldKey === "source_data" && w.message.includes("reference an upstream node"))).toBe(true)
  })

  it("errors when an archive has neither files nor include-all-run-files", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "archive", format: "zip", file_name: "bundle" } }),
      ],
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.fieldKey === "zip_files" && e.message.includes("Add at least one file"))).toBe(true)
  })

  it("does not raise the 'add a file' error when include-all-run-files is on", () => {
    // zip_files is a required kv field so the generic missing-required walk
    // still flags an empty map, but the friendly "Add at least one file"
    // archive-specific error must NOT fire once includeAll is set.
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "archive", format: "zip", file_name: "bundle", zip_include_run_files: true } }),
      ],
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.message.includes("Add at least one file"))).toBe(false)
  })

  it("flags a blank archive entry path and warns on an entry with no source", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({
          id: "out",
          type: "output",
          data: {
            label: "Out",
            output_kind: "archive",
            format: "zip",
            file_name: "bundle",
            zip_files: { "  ": "{{a.file}}", "readme.txt": "" },
          },
        }),
      ],
      [edge("trig", "out")],
    )
    expect(res.errors.some((e) => e.fieldKey === "zip_files" && e.message.includes("no path"))).toBe(true)
    expect(res.warnings.some((w) => w.fieldKey === "zip_files" && w.message.includes("no source"))).toBe(true)
  })
})

// ── Condition node branch wiring ────────────────────────────────────────────────

describe("validateGraph - condition node branches", () => {
  function condGraph(edges: Edge[]): Node[] {
    return [
      validTrigger(),
      node({ id: "c", type: "logic", data: { label: "If", subtype: "condition", expression: "input.x > 1" } }),
      node({ id: "yes", type: "output", data: { label: "Yes", output_kind: "run_result" } }),
      node({ id: "no", type: "output", data: { label: "No", output_kind: "run_result" } }),
    ]
  }

  it("errors when both true and false branches are unwired", () => {
    const res = validateGraph(condGraph([]), [edge("trig", "c")])
    expect(res.errors.some((e) => e.message.includes("TRUE branch"))).toBe(true)
    expect(res.errors.some((e) => e.message.includes("FALSE branch"))).toBe(true)
  })

  it("errors only on the missing branch when one is wired", () => {
    const edges = [edge("trig", "c"), edge("c", "yes", "true")]
    const res = validateGraph(condGraph(edges), edges)
    expect(res.errors.some((e) => e.message.includes("TRUE branch"))).toBe(false)
    expect(res.errors.some((e) => e.message.includes("FALSE branch"))).toBe(true)
  })

  it("does not complain when both branches are wired", () => {
    const edges = [edge("trig", "c"), edge("c", "yes", "true"), edge("c", "no", "false")]
    const res = validateGraph(condGraph(edges), edges)
    expect(res.errors.some((e) => e.message.includes("branch"))).toBe(false)
  })
})

// ── Loop node cap ───────────────────────────────────────────────────────────────

describe("validateGraph - loop node cap", () => {
  function loop(maxIterations: unknown): Node[] {
    return [
      validTrigger(),
      node({
        id: "l",
        type: "logic",
        data: { label: "Loop", subtype: "loop", items_path: "input.items", max_iterations: maxIterations },
      }),
      node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
    ]
  }

  it("errors when there is no positive max-iterations cap", () => {
    const res = validateGraph(loop(0), [edge("trig", "l"), edge("l", "out")])
    expect(res.errors.some((e) => e.fieldKey === "max_iterations" && e.message.includes("positive"))).toBe(true)
  })

  it("warns when the cap is suspiciously large (>1000)", () => {
    const res = validateGraph(loop(5000), [edge("trig", "l"), edge("l", "out")])
    expect(res.warnings.some((w) => w.fieldKey === "max_iterations" && w.message.includes("5000"))).toBe(true)
  })

  it("accepts a sensible cap", () => {
    const res = validateGraph(loop(50), [edge("trig", "l"), edge("l", "out")])
    expect(res.errors.some((e) => e.fieldKey === "max_iterations")).toBe(false)
    expect(res.warnings.some((w) => w.fieldKey === "max_iterations")).toBe(false)
  })
})

// ── Notify nodes ────────────────────────────────────────────────────────────────

describe("validateGraph - notify nodes", () => {
  it("requires a message for a telegram notify", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "n", type: "notify", data: { label: "TG", subtype: "telegram" } }),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
      ],
      [edge("trig", "n"), edge("n", "out")],
    )
    expect(res.errors.some((e) => e.nodeId === "n" && e.fieldKey === "message")).toBe(true)
  })

  it("requires both a title and body for a push notify", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "n", type: "notify", data: { label: "Push", subtype: "push" } }),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
      ],
      [edge("trig", "n"), edge("n", "out")],
    )
    expect(res.errors.some((e) => e.fieldKey === "title")).toBe(true)
    expect(res.errors.some((e) => e.fieldKey === "body")).toBe(true)
  })
})

// ── Image / conversation / wallet / memory ─────────────────────────────────────

describe("validateGraph - image node", () => {
  it("requires a prompt", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "img", type: "image", data: { label: "Img" } }),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
      ],
      [edge("trig", "img"), edge("img", "out")],
    )
    expect(res.errors.some((e) => e.nodeId === "img" && e.fieldKey === "prompt")).toBe(true)
  })
})

describe("validateGraph - conversation node", () => {
  it("requires a conversation_id", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "cv", type: "conversation", data: { label: "Cv", subtype: "read-recent" } }),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
      ],
      [edge("trig", "cv"), edge("cv", "out")],
    )
    expect(res.errors.some((e) => e.nodeId === "cv" && e.fieldKey === "conversation_id")).toBe(true)
  })

  it("warns when the conversation_id is not a UUID", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "cv", type: "conversation", data: { label: "Cv", subtype: "read-recent", conversation_id: "not-a-uuid" } }),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
      ],
      [edge("trig", "cv"), edge("cv", "out")],
    )
    expect(res.warnings.some((w) => w.nodeId === "cv" && w.fieldKey === "conversation_id")).toBe(true)
  })

  it("requires content for an append-message subtype", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({
          id: "cv",
          type: "conversation",
          data: {
            label: "Cv",
            subtype: "append-message",
            conversation_id: "11111111-2222-3333-4444-555555555555",
          },
        }),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
      ],
      [edge("trig", "cv"), edge("cv", "out")],
    )
    // valid UUID → no UUID warning, but content is required.
    expect(res.warnings.some((w) => w.nodeId === "cv" && w.fieldKey === "conversation_id")).toBe(false)
    expect(res.errors.some((e) => e.nodeId === "cv" && e.fieldKey === "content")).toBe(true)
  })
})

describe("validateGraph - wallet node", () => {
  it("requires a provider and a non-negative minimum balance", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "w", type: "wallet", data: { label: "W", min_balance_usd: -5 } }),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
      ],
      [edge("trig", "w"), edge("w", "out")],
    )
    expect(res.errors.some((e) => e.nodeId === "w" && e.fieldKey === "provider")).toBe(true)
    expect(res.errors.some((e) => e.nodeId === "w" && e.fieldKey === "min_balance_usd")).toBe(true)
  })

  it("accepts a provider with a valid threshold", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "w", type: "wallet", data: { label: "W", provider: "openai", min_balance_usd: 5 } }),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
      ],
      [edge("trig", "w"), edge("w", "out")],
    )
    expect(res.errors.some((e) => e.nodeId === "w" && (e.fieldKey === "provider" || e.fieldKey === "min_balance_usd"))).toBe(false)
  })
})

describe("validateGraph - memory node", () => {
  it("requires key + value for core-write", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "m", type: "memory", data: { label: "M", subtype: "core-write" } }),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
      ],
      [edge("trig", "m"), edge("m", "out")],
    )
    expect(res.errors.some((e) => e.nodeId === "m" && e.fieldKey === "key")).toBe(true)
    expect(res.errors.some((e) => e.nodeId === "m" && e.fieldKey === "value")).toBe(true)
  })

  it("requires a key for core-delete", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "m", type: "memory", data: { label: "M", subtype: "core-delete" } }),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
      ],
      [edge("trig", "m"), edge("m", "out")],
    )
    expect(res.errors.some((e) => e.nodeId === "m" && e.fieldKey === "key")).toBe(true)
  })

  it("requires a query for facts-search", () => {
    const res = validateGraph(
      [
        validTrigger(),
        node({ id: "m", type: "memory", data: { label: "M", subtype: "facts-search" } }),
        node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
      ],
      [edge("trig", "m"), edge("m", "out")],
    )
    expect(res.errors.some((e) => e.nodeId === "m" && e.fieldKey === "query")).toBe(true)
  })
})

// ── Disconnected-node checks ────────────────────────────────────────────────────

describe("validateGraph - connectivity", () => {
  it("errors when a non-entry node has no inbound edge", () => {
    const nodes = [
      validTrigger(),
      // viewer is neither entry nor exit; give it an outbound edge so only
      // the inbound error fires.
      node({ id: "v", type: "viewer", data: { label: "View" } }),
      node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
    ]
    const res = validateGraph(nodes, [edge("v", "out")])
    expect(res.errors.some((e) => e.nodeId === "v" && e.message.includes("no inbound connection"))).toBe(true)
  })

  it("warns when a non-exit node has no outbound edge", () => {
    const nodes = [
      validTrigger(),
      node({ id: "v", type: "viewer", data: { label: "Dangling viewer" } }),
    ]
    const res = validateGraph(nodes, [edge("trig", "v")])
    const warn = res.warnings.find((w) => w.nodeId === "v" && w.message.includes("no outbound connection"))
    expect(warn).toBeDefined()
    // labelOf() should prefer the human label over the node type.
    expect(warn?.message).toContain("Dangling viewer")
  })

  it("exempts a trigger from the inbound requirement", () => {
    const res = validateGraph([validTrigger()], [])
    expect(res.errors.some((e) => e.nodeId === "trig" && e.message.includes("no inbound connection"))).toBe(false)
  })

  it("treats an io:webhook node as an entry point (no inbound required)", () => {
    const nodes = [
      node({ id: "wh", type: "io", data: { label: "Hook", subtype: "webhook", path: "in" } }),
      node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
    ]
    const res = validateGraph(nodes, [edge("wh", "out")])
    expect(res.errors.some((e) => e.nodeId === "wh" && e.message.includes("no inbound connection"))).toBe(false)
  })

  it("exempts an output node from the outbound requirement", () => {
    const nodes = [
      validTrigger(),
      node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
    ]
    const res = validateGraph(nodes, [edge("trig", "out")])
    expect(res.warnings.some((w) => w.nodeId === "out" && w.message.includes("no outbound connection"))).toBe(false)
  })

  it("falls back to the node type in the connectivity message when no label is set", () => {
    const nodes = [
      validTrigger(),
      node({ id: "v", type: "viewer", data: {} }),
    ]
    const res = validateGraph(nodes, [edge("trig", "v")])
    const warn = res.warnings.find((w) => w.nodeId === "v" && w.message.includes("no outbound connection"))
    expect(warn?.message).toContain("viewer")
  })
})

// ── {{var}} reference scanning ─────────────────────────────────────────────────

describe("validateGraph - {{var}} reference check", () => {
  it("warns when a templated text field references an unknown node id", () => {
    const nodes = [
      validTrigger(),
      // io:transform has an `expression` multiline field that is scanned.
      node({
        id: "t",
        type: "io",
        data: { label: "Xf", subtype: "transform", expression: "{{ghostNode.value}} + 1" },
      }),
      node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
    ]
    const res = validateGraph(nodes, [edge("trig", "t"), edge("t", "out")])
    expect(res.warnings.some((w) => w.message.includes("{{ghostNode}}") && w.message.includes("unknown node id"))).toBe(true)
  })

  it("does not warn for the reserved prefixes (trigger / input / vars / payload)", () => {
    const nodes = [
      validTrigger(),
      node({
        id: "t",
        type: "io",
        data: { label: "Xf", subtype: "transform", expression: "{{trigger.payload.x}} {{input.y}} {{vars.z}} {{payload.q}}" },
      }),
      node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
    ]
    const res = validateGraph(nodes, [edge("trig", "t"), edge("t", "out")])
    expect(res.warnings.some((w) => w.message.includes("unknown node id"))).toBe(false)
  })

  it("does not warn when the {{var}} references an existing node id", () => {
    const nodes = [
      validTrigger(),
      node({ id: "src", type: "viewer", data: { label: "Src" } }),
      node({
        id: "t",
        type: "io",
        data: { label: "Xf", subtype: "transform", expression: "{{src.value}}" },
      }),
      node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
    ]
    const res = validateGraph(
      nodes,
      [edge("trig", "src"), edge("src", "t"), edge("t", "out")],
    )
    expect(res.warnings.some((w) => w.message.includes("unknown node id"))).toBe(false)
  })
})

// ── errorNodeIds aggregation ────────────────────────────────────────────────────

describe("validateGraph - errorNodeIds", () => {
  it("collects every node id that owns at least one error and ignores graph-scoped ones", () => {
    const nodes = [
      validTrigger(),
      node({ id: "a", type: "assistant", data: { label: "A" } }), // missing entitySlug + input
      node({ id: "img", type: "image", data: { label: "Img" } }), // missing prompt
    ]
    const res = validateGraph(nodes, [edge("trig", "a"), edge("a", "img"), edge("img", "trig")])
    expect(res.errorNodeIds.has("a")).toBe(true)
    expect(res.errorNodeIds.has("img")).toBe(true)
    // The "no Output node" warning is a warning, not an error, and graph-scoped
    // anyway - it should never seed errorNodeIds with null.
    expect(res.errorNodeIds.has("null" as unknown as string)).toBe(false)
    expect([...res.errorNodeIds].every((id) => typeof id === "string")).toBe(true)
  })

  it("returns an empty Set when there are no node-scoped errors", () => {
    // A lone valid trigger only produces graph-scoped warnings (no output).
    const res = validateGraph([validTrigger()], [])
    expect(res.errorNodeIds.size).toBe(0)
  })
})

// ── Defensive / edge inputs ────────────────────────────────────────────────────

describe("validateGraph - defensive inputs", () => {
  it("tolerates a node with undefined data and no type without throwing", () => {
    // No type → specFor("") → null → `if (!spec) continue` short-circuits the
    // ENTIRE per-node body, so an unspec'd node draws no node-scoped issues at
    // all (not even connectivity). data ?? {} guards the missing data. The
    // point of this case is that the walker survives the degenerate node.
    const ghost = { id: "g", position: { x: 0, y: 0 } } as unknown as Node
    const res = validateGraph([validTrigger(), ghost], [])
    expect(res.errors.some((e) => e.nodeId === "g")).toBe(false)
    expect(res.warnings.some((w) => w.nodeId === "g")).toBe(false)
  })

  it("uses a non-string subtype as 'no subtype' when resolving the spec", () => {
    // data.subtype is a number → the `typeof === "string"` guard yields
    // undefined, so specFor falls back to the bare `logic` type (no spec).
    const nodes = [
      validTrigger(),
      node({ id: "x", type: "logic", data: { label: "X", subtype: 99 } }),
      node({ id: "out", type: "output", data: { label: "Out", output_kind: "run_result" } }),
    ]
    const res = validateGraph(nodes, [edge("trig", "x"), edge("x", "out")])
    // bare "logic" has no registry entry → no spec → no condition/loop checks.
    expect(res.errors.some((e) => e.nodeId === "x" && e.message.includes("branch"))).toBe(false)
  })

  it("treats a non-string trigger mode as the 'manual' default", () => {
    // mode is a number → falls back to "manual"; none of the schedule /
    // webhook branches run, so the only issue is the graph-level no-output.
    const res = validateGraph([node({ id: "trig", type: "trigger", data: { label: "Start", mode: 7 } })], [])
    expect(res.errors).toEqual([])
  })
})

// ── End-to-end smoke ───────────────────────────────────────────────────────────

describe("validateGraph - fully valid graph", () => {
  it("produces no errors for a clean trigger → tool → output chain", () => {
    const nodes = [
      validTrigger(),
      node({
        id: "tool",
        type: "tool",
        data: { label: "Tool", entitySlug: "web_search" },
      }),
      node({
        id: "out",
        type: "output",
        data: { label: "Out", output_kind: "document", format: "txt", file_name: "report", source_content: "{{tool.result}}" },
      }),
    ]
    const edges = [edge("trig", "tool"), edge("tool", "out")]
    const res = validateGraph(nodes, edges)
    expect(res.errors).toEqual([])
    expect(res.errorNodeIds.size).toBe(0)
  })
})
