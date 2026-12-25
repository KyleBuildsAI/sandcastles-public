/**
 * Unit tests for the workflow node-specs registry + helpers.
 *
 * node-specs.ts is a PURE LOGIC / data module - no React, no fetch, no
 * I/O. It exports:
 *   - NODE_SPECS: the per-node FieldSpec registry that drives NodeInspector.
 *   - specFor(nodeType, subtype?): resolves a spec, canonicalizing the
 *     canvas-only `workflowOutput` alias to `output`, preferring the
 *     `type:subtype` key, falling back to the bare type, else null.
 *   - missingRequired(spec, data): keys of required fields the user has not
 *     filled, skipping fields gated out by `visibleIf`. Drives the private
 *     isEmpty(value, type) across every field-type branch.
 *   - fieldsBySection(spec): groups fields by section in canonical order,
 *     applying the section-default rule (required→"required", else
 *     "advanced") for specs that omit `section`.
 *
 * These are plain data-in / data-out assertions, so no render or provider
 * wrapper is needed. The internal isEmpty + visibleIf predicates are driven
 * through the public surface (missingRequired) plus direct invocation of the
 * `visibleIf` closures embedded in the registry.
 */
import { describe, it, expect } from "vitest"
import {
  NODE_SPECS,
  specFor,
  missingRequired,
  fieldsBySection,
} from "../node-specs"
import type { NodeSpec, FieldSpec, FieldSection } from "../node-specs"

// ── Helpers ──────────────────────────────────────────────────────────────

/** Build a minimal NodeSpec with a custom field list. */
function spec(fields: FieldSpec[]): NodeSpec {
  return { title: "Test", fields }
}

/** Pull a single field out of a registry spec by key (first match). */
function fieldOf(s: NodeSpec, key: string): FieldSpec {
  const f = s.fields.find((x) => x.key === key)
  if (!f) throw new Error(`field ${key} not found`)
  return f
}

/** Find a registry field by key whose visibleIf is defined (first match). */
function gatedField(s: NodeSpec, key: string): FieldSpec {
  const f = s.fields.find((x) => x.key === key && typeof x.visibleIf === "function")
  if (!f) throw new Error(`gated field ${key} not found`)
  return f
}

// ── NODE_SPECS registry shape ─────────────────────────────────────────────

describe("NODE_SPECS registry", () => {
  it("registers every documented node type and subtype key", () => {
    const keys = Object.keys(NODE_SPECS)
    for (const k of [
      "trigger", "output", "assistant", "model", "agent", "tool", "mcp",
      "skill", "logic:condition", "logic:loop", "logic:wait", "io:http",
      "io:postgres", "io:transform", "io:webhook", "file:read", "file:write",
      "notify:telegram", "notify:discord", "notify:push", "notify:email",
      "notify:dashboard", "memory:core-read", "memory:core-write",
      "memory:core-delete", "memory:facts-search", "image",
      "conversation:append-message", "conversation:read-recent", "wallet",
      "viewer", "profile", "checkpoint", "group", "workflow:invoke",
      "reflect:apply", "alert:emit", "sandbox:exec",
    ]) {
      expect(keys).toContain(k)
    }
  })

  it("gives every spec a non-empty title and a fields array", () => {
    for (const [key, s] of Object.entries(NODE_SPECS)) {
      expect(typeof s.title, key).toBe("string")
      expect(s.title.length, key).toBeGreaterThan(0)
      expect(Array.isArray(s.fields), key).toBe(true)
      expect(s.fields.length, key).toBeGreaterThan(0)
    }
  })

  it("starts every spec with the shared label field (required, in 'required' section)", () => {
    for (const [key, s] of Object.entries(NODE_SPECS)) {
      const label = s.fields[0]
      expect(label.key, key).toBe("label")
      expect(label.required, key).toBe(true)
      expect(label.section, key).toBe("required")
    }
  })

  it("validates field internal consistency: select/multi-entity have options/entityKind", () => {
    for (const [key, s] of Object.entries(NODE_SPECS)) {
      for (const f of s.fields) {
        if (f.type === "select") {
          expect(Array.isArray(f.options), `${key}.${f.key}`).toBe(true)
          expect((f.options ?? []).length, `${key}.${f.key}`).toBeGreaterThan(0)
        }
        if (f.type === "entity" || f.type === "multi-entity") {
          expect(typeof f.entityKind, `${key}.${f.key}`).toBe("string")
        }
      }
    }
  })

  it("marks exactly the standalone-capable nodes testable", () => {
    const testable = Object.entries(NODE_SPECS)
      .filter(([, s]) => s.testable)
      .map(([k]) => k)
      .sort()
    expect(testable).toEqual(
      ["io:http", "io:postgres", "logic:condition", "logic:wait", "tool", "trigger"].sort(),
    )
  })
})

// ── specFor ────────────────────────────────────────────────────────────────

describe("specFor", () => {
  it("resolves a bare node type", () => {
    const s = specFor("assistant")
    expect(s).not.toBeNull()
    expect(s).toBe(NODE_SPECS.assistant)
    expect(s?.title).toBe("Assistant")
  })

  it("prefers the type:subtype variant when a subtype is given", () => {
    const s = specFor("logic", "condition")
    expect(s).toBe(NODE_SPECS["logic:condition"])
    expect(s?.title).toBe("Condition")
  })

  it("falls back to the bare type when the subtype variant does not exist", () => {
    // `assistant` has no subtype keys, so an unknown subtype falls back.
    const s = specFor("assistant", "nonexistent-subtype")
    expect(s).toBe(NODE_SPECS.assistant)
  })

  it("canonicalizes the canvas-only workflowOutput alias to output", () => {
    expect(specFor("workflowOutput")).toBe(NODE_SPECS.output)
  })

  it("canonicalizes workflowOutput even with a subtype that does not match", () => {
    expect(specFor("workflowOutput", "anything")).toBe(NODE_SPECS.output)
  })

  it("returns null for an unknown node type", () => {
    expect(specFor("definitely-not-a-node")).toBeNull()
  })

  it("returns null for an unknown type even with a subtype", () => {
    expect(specFor("ghost", "phantom")).toBeNull()
  })

  it("resolves multi-segment subtype families (memory, notify, conversation, io, file)", () => {
    expect(specFor("memory", "core-read")).toBe(NODE_SPECS["memory:core-read"])
    expect(specFor("notify", "telegram")).toBe(NODE_SPECS["notify:telegram"])
    expect(specFor("conversation", "read-recent")).toBe(NODE_SPECS["conversation:read-recent"])
    expect(specFor("io", "http")).toBe(NODE_SPECS["io:http"])
    expect(specFor("file", "write")).toBe(NODE_SPECS["file:write"])
  })
})

// ── missingRequired + isEmpty branches ──────────────────────────────────────

describe("missingRequired - basic required/optional handling", () => {
  it("returns a required text key when empty and not when filled", () => {
    const s = spec([
      { key: "label", label: "Label", type: "text", required: true, section: "required" },
    ])
    expect(missingRequired(s, {})).toEqual(["label"])
    expect(missingRequired(s, { label: "Hello" })).toEqual([])
  })

  it("ignores non-required fields entirely", () => {
    const s = spec([
      { key: "label", label: "Label", type: "text", required: true, section: "required" },
      { key: "note", label: "Note", type: "text", section: "advanced" },
    ])
    expect(missingRequired(s, {})).toEqual(["label"])
  })

  it("treats a whitespace-only string as empty", () => {
    const s = spec([{ key: "url", label: "URL", type: "text", required: true }])
    expect(missingRequired(s, { url: "   " })).toEqual(["url"])
    expect(missingRequired(s, { url: " x " })).toEqual([])
  })

  it("treats null and undefined as empty for any type", () => {
    const s = spec([{ key: "n", label: "N", type: "number", required: true }])
    expect(missingRequired(s, { n: null })).toEqual(["n"])
    expect(missingRequired(s, { n: undefined })).toEqual(["n"])
    expect(missingRequired(s, {})).toEqual(["n"])
  })

  it("treats a present number (incl. 0) as filled", () => {
    const s = spec([{ key: "n", label: "N", type: "number", required: true }])
    expect(missingRequired(s, { n: 0 })).toEqual([])
    expect(missingRequired(s, { n: 42 })).toEqual([])
  })

  it("treats a present boolean (incl. false) as filled", () => {
    const s = spec([{ key: "b", label: "B", type: "boolean", required: true }])
    expect(missingRequired(s, { b: false })).toEqual([])
    expect(missingRequired(s, { b: true })).toEqual([])
  })

  it("collects multiple missing keys in field order", () => {
    const s = spec([
      { key: "a", label: "A", type: "text", required: true },
      { key: "b", label: "B", type: "text", required: true },
      { key: "c", label: "C", type: "text", required: true },
    ])
    expect(missingRequired(s, { b: "set" })).toEqual(["a", "c"])
  })
})

describe("missingRequired - isEmpty per field-type", () => {
  it("schedule-builder: object without repeat is empty, with repeat is filled", () => {
    const s = spec([
      { key: "sb", label: "SB", type: "schedule-builder", required: true },
    ])
    expect(missingRequired(s, { sb: {} })).toEqual(["sb"]) // no repeat
    expect(missingRequired(s, { sb: "not-an-object" })).toEqual(["sb"]) // non-object
    expect(missingRequired(s, { sb: { repeat: "weekly" } })).toEqual([]) // has repeat
  })

  it("kv: empty object / missing is empty, populated object is filled", () => {
    const s = spec([{ key: "kv", label: "KV", type: "kv", required: true }])
    expect(missingRequired(s, { kv: {} })).toEqual(["kv"])
    expect(missingRequired(s, {})).toEqual(["kv"])
    expect(missingRequired(s, { kv: { Header: "value" } })).toEqual([])
  })

  it("string-list: empty array / missing is empty, non-empty array is filled", () => {
    const s = spec([{ key: "sl", label: "SL", type: "string-list", required: true }])
    expect(missingRequired(s, { sl: [] })).toEqual(["sl"])
    expect(missingRequired(s, {})).toEqual(["sl"])
    expect(missingRequired(s, { sl: ["$1"] })).toEqual([])
    // The generic string branch runs before the string-list branch, so a
    // non-empty string short-circuits to "filled" (it never reaches the
    // Array.isArray check). Documents the real ordering.
    expect(missingRequired(s, { sl: "nope" })).toEqual([])
  })

  it("multi-entity: empty / non-array is empty, non-empty array is filled", () => {
    const s = spec([{ key: "me", label: "ME", type: "multi-entity", required: true }])
    expect(missingRequired(s, { me: [] })).toEqual(["me"])
    expect(missingRequired(s, { me: 7 })).toEqual(["me"])
    expect(missingRequired(s, { me: ["tool-a"] })).toEqual([])
  })

  it("inputs-builder: a present value never counts as required-empty (zero inputs is valid)", () => {
    const s = spec([{ key: "inputs", label: "Inputs", type: "inputs-builder", required: true }])
    // The null/undefined guard runs first, so an absent key is still empty.
    expect(missingRequired(s, {})).toEqual(["inputs"])
    // Once a value is present (even an empty array), the inputs-builder branch
    // short-circuits to "filled".
    expect(missingRequired(s, { inputs: [] })).toEqual([])
    expect(missingRequired(s, { inputs: [{ name: "x" }] })).toEqual([])
  })

  it("source-picker: non-string / blank is empty, a template string is filled", () => {
    const s = spec([{ key: "sp", label: "SP", type: "source-picker", required: true }])
    expect(missingRequired(s, { sp: "" })).toEqual(["sp"])
    expect(missingRequired(s, { sp: "   " })).toEqual(["sp"])
    expect(missingRequired(s, { sp: 123 })).toEqual(["sp"])
    expect(missingRequired(s, { sp: "{{trigger.payload.x}}" })).toEqual([])
  })

  it("json/other types: a non-empty string is filled, blank is empty, non-string present value is filled", () => {
    const s = spec([{ key: "j", label: "J", type: "json", required: true }])
    expect(missingRequired(s, { j: "" })).toEqual(["j"])
    expect(missingRequired(s, { j: '{"a":1}' })).toEqual([])
    // A non-string, present (non-nullish) value hits the final `return false`.
    expect(missingRequired(s, { j: { a: 1 } })).toEqual([])
  })
})

describe("missingRequired - visibleIf gating", () => {
  it("skips a required field whose visibleIf is false", () => {
    const s = spec([
      { key: "mode", label: "Mode", type: "text", required: true },
      {
        key: "path", label: "Path", type: "text", required: true,
        visibleIf: (d) => d.mode === "webhook",
      },
    ])
    // mode set to manual → path is hidden → not required.
    expect(missingRequired(s, { mode: "manual" })).toEqual([])
  })

  it("enforces a required field whose visibleIf is true", () => {
    const s = spec([
      { key: "mode", label: "Mode", type: "text", required: true },
      {
        key: "path", label: "Path", type: "text", required: true,
        visibleIf: (d) => d.mode === "webhook",
      },
    ])
    expect(missingRequired(s, { mode: "webhook" })).toEqual(["path"])
    expect(missingRequired(s, { mode: "webhook", path: "hook" })).toEqual([])
  })
})

describe("missingRequired - real registry specs", () => {
  it("trigger: requires label + mode out of the box, but not the gated mode-specific fields", () => {
    const trigger = NODE_SPECS.trigger
    // Empty data: label + mode missing; webhook_path/event_source are gated out.
    expect(missingRequired(trigger, {})).toEqual(["label", "mode"])
  })

  it("trigger: webhook mode surfaces the required webhook_path", () => {
    const trigger = NODE_SPECS.trigger
    const missing = missingRequired(trigger, { label: "T", mode: "webhook" })
    expect(missing).toContain("webhook_path")
  })

  it("trigger: project_event mode surfaces the required event_source", () => {
    const trigger = NODE_SPECS.trigger
    const missing = missingRequired(trigger, { label: "T", mode: "project_event" })
    expect(missing).toContain("event_source")
    expect(missing).not.toContain("webhook_path")
  })

  it("trigger: a fully-filled webhook trigger has no missing required fields", () => {
    const trigger = NODE_SPECS.trigger
    expect(
      missingRequired(trigger, { label: "T", mode: "webhook", webhook_path: "hook" }),
    ).toEqual([])
  })

  it("io:http: GET hides the body/body_format requirement; required url stays", () => {
    const http = NODE_SPECS["io:http"]
    const missing = missingRequired(http, { label: "H", method: "GET" })
    // url is required + visible regardless of method.
    expect(missing).toContain("url")
  })

  it("io:http: fully filled GET request is satisfied", () => {
    const http = NODE_SPECS["io:http"]
    expect(
      missingRequired(http, { label: "H", method: "GET", url: "https://x" }),
    ).toEqual([])
  })

  it("output: document/docx surfaces the required source_content (gated by output_kind)", () => {
    const output = NODE_SPECS.output
    const missing = missingRequired(output, {
      label: "O", output_kind: "document", format: "docx",
    })
    expect(missing).toContain("source_content")
    expect(missing).toContain("file_name")
  })
})

// ── visibleIf predicates exercised directly ──────────────────────────────────

describe("visibleIf predicates on registry fields", () => {
  it("trigger.schedule_builder shows only in schedule mode", () => {
    const f = gatedField(NODE_SPECS.trigger, "schedule_builder")
    expect(f.visibleIf!({ mode: "schedule" })).toBe(true)
    expect(f.visibleIf!({ mode: "manual" })).toBe(false)
  })

  it("trigger.webhook_secret shows only in webhook mode", () => {
    const f = gatedField(NODE_SPECS.trigger, "webhook_secret")
    expect(f.visibleIf!({ mode: "webhook" })).toBe(true)
    expect(f.visibleIf!({ mode: "chat_message" })).toBe(false)
  })

  it("output document_title shows for document docx/pdf only", () => {
    const f = gatedField(NODE_SPECS.output, "document_title")
    expect(f.visibleIf!({ output_kind: "document", format: "pdf" })).toBe(true)
    expect(f.visibleIf!({ output_kind: "document", format: "docx" })).toBe(true)
    expect(f.visibleIf!({ output_kind: "document", format: "txt" })).toBe(false)
    expect(f.visibleIf!({ output_kind: "document" })).toBe(false) // format undefined
  })

  it("output page_size shows for pdf documents only", () => {
    const f = gatedField(NODE_SPECS.output, "page_size")
    expect(f.visibleIf!({ output_kind: "document", format: "pdf" })).toBe(true)
    expect(f.visibleIf!({ output_kind: "document", format: "docx" })).toBe(false)
  })

  it("output media source_data shows for image/audio/video kinds", () => {
    // There are two `source_data` source-picker fields; grab the media one
    // (it includes image/audio/video in its visibleIf).
    const media = NODE_SPECS.output.fields.find(
      (x) => x.key === "source_data" && x.visibleIf?.({ output_kind: "image" }) === true,
    )
    expect(media).toBeDefined()
    expect(media!.visibleIf!({ output_kind: "audio" })).toBe(true)
    expect(media!.visibleIf!({ output_kind: "video" })).toBe(true)
    expect(media!.visibleIf!({ output_kind: "data" })).toBe(false)
  })

  it("output file_name shows for any non-run_result kind", () => {
    const f = gatedField(NODE_SPECS.output, "file_name")
    expect(f.visibleIf!({ output_kind: "document" })).toBe(true)
    expect(f.visibleIf!({ output_kind: "run_result" })).toBe(false)
    expect(f.visibleIf!({})).toBe(false) // falsy output_kind
  })

  it("io:http body fields hide for GET, show for non-GET", () => {
    const body = gatedField(NODE_SPECS["io:http"], "body")
    expect(body.visibleIf!({ method: "GET" })).toBe(false)
    expect(body.visibleIf!({ method: "POST" })).toBe(true)
  })

  it("checkpoint expression shows only for auto_when policy", () => {
    const f = gatedField(NODE_SPECS.checkpoint, "expression")
    expect(f.visibleIf!({ policy: "auto_when" })).toBe(true)
    expect(f.visibleIf!({ policy: "manual" })).toBe(false)
  })

  it("checkpoint timeoutSeconds shows only for timeout policy", () => {
    const f = gatedField(NODE_SPECS.checkpoint, "timeoutSeconds")
    expect(f.visibleIf!({ policy: "timeout" })).toBe(true)
    expect(f.visibleIf!({ policy: "auto_when" })).toBe(false)
  })

  it("group iteration fields gate on iterationMode", () => {
    const concurrency = gatedField(NODE_SPECS.group, "concurrency")
    expect(concurrency.visibleIf!({ iterationMode: "array" })).toBe(true)
    expect(concurrency.visibleIf!({ iterationMode: "condition" })).toBe(false)

    const arrPath = gatedField(NODE_SPECS.group, "inputArrayPath")
    expect(arrPath.visibleIf!({})).toBe(true) // default/undefined → array mode
    expect(arrPath.visibleIf!({ iterationMode: "array" })).toBe(true)
    expect(arrPath.visibleIf!({ iterationMode: "count" })).toBe(false)

    const count = gatedField(NODE_SPECS.group, "iterationCount")
    expect(count.visibleIf!({ iterationMode: "count" })).toBe(true)
    expect(count.visibleIf!({ iterationMode: "array" })).toBe(false)

    const cond = gatedField(NODE_SPECS.group, "iterationCondition")
    expect(cond.visibleIf!({ iterationMode: "condition" })).toBe(true)
    expect(cond.visibleIf!({ iterationMode: "count" })).toBe(false)

    const maxIter = gatedField(NODE_SPECS.group, "maxIterations")
    expect(maxIter.visibleIf!({ iterationMode: "condition" })).toBe(true)
    expect(maxIter.visibleIf!({ iterationMode: "array" })).toBe(false)
  })

  it("trigger chat/file/event fields gate on their mode", () => {
    const chat = gatedField(NODE_SPECS.trigger, "chat_assistant_slug")
    expect(chat.visibleIf!({ mode: "chat_message" })).toBe(true)
    expect(chat.visibleIf!({ mode: "manual" })).toBe(false)

    const file = gatedField(NODE_SPECS.trigger, "file_path_glob")
    expect(file.visibleIf!({ mode: "file_uploaded" })).toBe(true)
    expect(file.visibleIf!({ mode: "manual" })).toBe(false)

    const event = gatedField(NODE_SPECS.trigger, "event_source")
    expect(event.visibleIf!({ mode: "project_event" })).toBe(true)
    expect(event.visibleIf!({ mode: "webhook" })).toBe(false)

    const cron = gatedField(NODE_SPECS.trigger, "schedule")
    expect(cron.visibleIf!({ mode: "schedule" })).toBe(true)
    expect(cron.visibleIf!({ mode: "manual" })).toBe(false)
  })
})

// ── fieldsBySection ──────────────────────────────────────────────────────────

describe("fieldsBySection", () => {
  it("returns all six section buckets even when some are empty", () => {
    const out = fieldsBySection(spec([
      { key: "label", label: "Label", type: "text", required: true, section: "required" },
    ]))
    const sections: FieldSection[] = ["required", "inputs", "outputs", "behavior", "advanced", "developer"]
    for (const sec of sections) {
      expect(Array.isArray(out[sec]), sec).toBe(true)
    }
    expect(out.required).toHaveLength(1)
    expect(out.inputs).toEqual([])
    expect(out.outputs).toEqual([])
    expect(out.behavior).toEqual([])
    expect(out.advanced).toEqual([])
    expect(out.developer).toEqual([])
  })

  it("respects an explicit section on each field", () => {
    const out = fieldsBySection(spec([
      { key: "a", label: "A", type: "text", section: "required" },
      { key: "b", label: "B", type: "text", section: "behavior" },
      { key: "c", label: "C", type: "text", section: "developer" },
      { key: "d", label: "D", type: "text", section: "advanced" },
    ]))
    expect(out.required.map((f) => f.key)).toEqual(["a"])
    expect(out.behavior.map((f) => f.key)).toEqual(["b"])
    expect(out.developer.map((f) => f.key)).toEqual(["c"])
    expect(out.advanced.map((f) => f.key)).toEqual(["d"])
  })

  it("defaults a section-less required field to 'required'", () => {
    const out = fieldsBySection(spec([
      { key: "r", label: "R", type: "text", required: true },
    ]))
    expect(out.required.map((f) => f.key)).toEqual(["r"])
    expect(out.advanced).toEqual([])
  })

  it("defaults a section-less non-required field to 'advanced'", () => {
    const out = fieldsBySection(spec([
      { key: "o", label: "O", type: "text" },
    ]))
    expect(out.advanced.map((f) => f.key)).toEqual(["o"])
    expect(out.required).toEqual([])
  })

  it("preserves field order within a section bucket", () => {
    const out = fieldsBySection(spec([
      { key: "x", label: "X", type: "text", section: "behavior" },
      { key: "y", label: "Y", type: "text", section: "behavior" },
      { key: "z", label: "Z", type: "text", section: "behavior" },
    ]))
    expect(out.behavior.map((f) => f.key)).toEqual(["x", "y", "z"])
  })

  it("partitions a real registry spec across buckets without dropping fields", () => {
    const tool = NODE_SPECS.tool
    const out = fieldsBySection(tool)
    const totalBucketed = (Object.keys(out) as FieldSection[])
      .reduce((acc, sec) => acc + out[sec].length, 0)
    expect(totalBucketed).toBe(tool.fields.length)
    // labelField is required → required bucket; config is developer.
    expect(out.required.some((f) => f.key === "label")).toBe(true)
    expect(out.developer.some((f) => f.key === "config")).toBe(true)
    // notesField (description) is developer-sectioned on every spec.
    expect(out.developer.some((f) => f.key === "description")).toBe(true)
  })

  it("every registry spec partitions losslessly (sum of buckets == field count)", () => {
    for (const [key, s] of Object.entries(NODE_SPECS)) {
      const out = fieldsBySection(s)
      const total = (Object.keys(out) as FieldSection[])
        .reduce((acc, sec) => acc + out[sec].length, 0)
      expect(total, key).toBe(s.fields.length)
    }
  })
})

// ── Cross-cutting: every registry visibleIf is callable without throwing ─────

describe("registry visibleIf robustness", () => {
  it("invokes every field.visibleIf with an empty data object without throwing", () => {
    for (const [key, s] of Object.entries(NODE_SPECS)) {
      for (const f of s.fields) {
        if (typeof f.visibleIf === "function") {
          expect(() => f.visibleIf!({}), `${key}.${f.key}`).not.toThrow()
          expect(typeof f.visibleIf!({}), `${key}.${f.key}`).toBe("boolean")
        }
      }
    }
  })
})
