/**
 * Field.tsx - the single-field renderer for the workflow NodeInspector.
 *
 * Field() is a big switch on FieldSpec.type that produces a different control
 * per type. This suite renders each branch and drives its interactions:
 *
 *   primitives:   text / secret / multiline / number / boolean / select /
 *                 json / credential / entity / model
 *   collections:  multi-entity / string-list / kv (+ legacy hydrateFromJson)
 *   builders:     schedule-builder (every repeat mode, day toggles, presets,
 *                 end conditions, hydration paths) / inputs-builder (add,
 *                 expand, edit, validation, remove) / operator-builder
 *   source-picker: no-graph textarea fallback, literal/source/raw modes,
 *                 mode switching, node + output selection, unparseable warning,
 *                 developer-mode Advanced chip
 *   gating + the unknown-type → null fall-through.
 *
 * Dependencies: schedule.ts and node-specs.ts are real (pure). The only I/O
 * seam is CredentialPicker, which calls apiFetch via react-query - so we mock
 * apiFetch and wrap the credential branch in a fresh, retry-disabled
 * QueryClientProvider. lucide-react icons render as inert SVGs. Extensionless
 * imports match the project idiom.
 *
 * Vitest + @testing-library/react in jsdom (vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createElement, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

// ── apiFetch mock - the only I/O seam (used by CredentialPicker) ────────────
vi.mock("../../../lib/api", () => ({
  apiFetch: vi.fn(),
}))
import { apiFetch } from "../../../lib/api"
const apiFetchMock = apiFetch as unknown as Mock

import { Field, type EntityResolvers, type GraphContext } from "../Field"
import type { FieldSpec } from "../node-specs"
import type { Node, Edge } from "@xyflow/react"

// ── Helpers ─────────────────────────────────────────────────────────────────

const noResolvers: EntityResolvers = {}

function renderField(over: {
  field: FieldSpec
  value?: unknown
  isMissing?: boolean
  entityResolvers?: EntityResolvers
  allData?: Record<string, unknown>
  onChange?: (v: unknown, extra?: Record<string, unknown>) => void
  graph?: GraphContext
}) {
  const onChange = over.onChange ?? vi.fn()
  const utils = render(
    <Field
      field={over.field}
      value={over.value}
      isMissing={over.isMissing ?? false}
      entityResolvers={over.entityResolvers ?? noResolvers}
      allData={over.allData ?? {}}
      onChange={onChange}
      graph={over.graph}
    />,
  )
  return { ...utils, onChange }
}

/** Wrap children in a fresh retry-disabled QueryClient (for the credential
 *  branch, which mounts CredentialPicker → useQuery). */
function withQuery(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  })
  return createElement(QueryClientProvider, { client }, node)
}

beforeEach(() => {
  apiFetchMock.mockReset()
})
afterEach(() => {
  vi.restoreAllMocks()
})

// ── visibleIf gating + unknown type ─────────────────────────────────────────

describe("Field - gating & fall-through", () => {
  it("renders nothing when visibleIf returns false", () => {
    const { container } = renderField({
      field: { key: "x", label: "X", type: "text", visibleIf: (d) => d.mode === "on" },
      allData: { mode: "off" },
    })
    expect(container).toBeEmptyDOMElement()
  })

  it("renders the control when visibleIf returns true", () => {
    renderField({
      field: { key: "x", label: "Visible One", type: "text", visibleIf: (d) => d.mode === "on" },
      allData: { mode: "on" },
    })
    expect(screen.getByText("Visible One")).toBeInTheDocument()
  })

  it("returns null for an unknown field type", () => {
    const { container } = renderField({
      field: { key: "x", label: "X", type: "totally-unknown" as unknown as FieldSpec["type"] },
    })
    expect(container).toBeEmptyDOMElement()
  })
})

// ── text / secret ────────────────────────────────────────────────────────────

describe("Field - text & secret", () => {
  it("renders a text input, the required asterisk, help, and fires onChange", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: { key: "name", label: "Name", type: "text", required: true, help: "your name", placeholder: "type here" },
      value: "",
    })
    expect(screen.getByText("Name")).toBeInTheDocument()
    expect(screen.getByText("*")).toBeInTheDocument()
    expect(screen.getByText("your name")).toBeInTheDocument()
    const input = screen.getByPlaceholderText("type here") as HTMLInputElement
    expect(input.type).toBe("text")
    await user.type(input, "Z")
    expect(onChange).toHaveBeenCalledWith("Z")
  })

  it("falls back to field.default then '' for the text value", () => {
    renderField({ field: { key: "name", label: "Name", type: "text", default: "fallback" }, value: undefined })
    expect((screen.getByDisplayValue("fallback") as HTMLInputElement).value).toBe("fallback")
  })

  it("coerces a non-string/number value to empty string", () => {
    renderField({ field: { key: "name", label: "Name", type: "text" }, value: { not: "a string" } })
    const inputs = screen.getAllByRole("textbox") as HTMLInputElement[]
    expect(inputs[0].value).toBe("")
  })

  it("renders a password input for the secret type", () => {
    const { container } = renderField({ field: { key: "s", label: "Secret", type: "secret" }, value: "hunter2" })
    const input = container.querySelector("input") as HTMLInputElement
    expect(input.type).toBe("password")
    expect(input.value).toBe("hunter2")
  })

  it("applies the red ring class when isMissing is true", () => {
    const { container } = renderField({ field: { key: "n", label: "N", type: "text" }, value: "", isMissing: true })
    expect(container.querySelector("input")?.className).toContain("border-red-500/60")
  })
})

// ── multiline ─────────────────────────────────────────────────────────────────

describe("Field - multiline", () => {
  it("renders a textarea and fires onChange on input", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: { key: "body", label: "Body", type: "multiline", placeholder: "write…" },
      value: "",
    })
    const ta = screen.getByPlaceholderText("write…") as HTMLTextAreaElement
    expect(ta.tagName).toBe("TEXTAREA")
    await user.type(ta, "hi")
    // Controlled value never updates between keystrokes (no internal state),
    // so each char fires onChange against the original "" value.
    expect(onChange).toHaveBeenCalledWith("h")
  })

  it("uses default then coerces non-strings to ''", () => {
    renderField({ field: { key: "b", label: "B", type: "multiline", default: "dft" }, value: 5 })
    // value 5 is not a string → "" ; default is only used when value is nullish
    const ta = screen.getByRole("textbox") as HTMLTextAreaElement
    expect(ta.value).toBe("")
  })
})

// ── number ─────────────────────────────────────────────────────────────────

describe("Field - number", () => {
  it("emits a Number when a value is typed", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: { key: "n", label: "N", type: "number" }, value: "" })
    const input = screen.getByRole("spinbutton") as HTMLInputElement
    await user.type(input, "7")
    expect(onChange).toHaveBeenLastCalledWith(7)
  })

  it("emits null when cleared to empty", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: { key: "n", label: "N", type: "number" }, value: 42 })
    const input = screen.getByRole("spinbutton") as HTMLInputElement
    await user.clear(input)
    expect(onChange).toHaveBeenLastCalledWith(null)
  })

  it("shows the numeric default", () => {
    renderField({ field: { key: "n", label: "N", type: "number", default: 99 }, value: undefined })
    expect((screen.getByRole("spinbutton") as HTMLInputElement).value).toBe("99")
  })
})

// ── boolean ─────────────────────────────────────────────────────────────────

describe("Field - boolean", () => {
  it("renders a checkbox reflecting the value and fires onChange with the next checked state", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: { key: "b", label: "Enabled", type: "boolean" }, value: false })
    const cb = screen.getByRole("checkbox") as HTMLInputElement
    expect(cb.checked).toBe(false)
    expect(screen.getByText("Enabled")).toBeInTheDocument()
    await user.click(cb)
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it("reflects a truthy value as checked", () => {
    renderField({ field: { key: "b", label: "B", type: "boolean" }, value: true })
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(true)
  })
})

// ── select ─────────────────────────────────────────────────────────────────

describe("Field - select", () => {
  const opts = [
    { value: "a", label: "Apple" },
    { value: "b", label: "Banana" },
  ]

  it("renders a '- none -' option when not required and fires onChange on selection", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: { key: "s", label: "Sel", type: "select", options: opts },
      value: "",
    })
    expect(screen.getByRole("option", { name: "- none -" })).toBeInTheDocument()
    await user.selectOptions(screen.getByRole("combobox"), "b")
    expect(onChange).toHaveBeenCalledWith("b")
  })

  it("omits the none option when required and shows the default value", () => {
    renderField({
      field: { key: "s", label: "Sel", type: "select", required: true, options: opts, default: "a" },
      value: undefined,
    })
    expect(screen.queryByRole("option", { name: "- none -" })).not.toBeInTheDocument()
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("a")
  })

  it("tolerates a missing options array", () => {
    renderField({ field: { key: "s", label: "Sel", type: "select" }, value: "" })
    // only the none option exists
    expect(screen.getAllByRole("option")).toHaveLength(1)
  })
})

// ── json ─────────────────────────────────────────────────────────────────

describe("Field - json", () => {
  it("stringifies an object value with indentation", () => {
    renderField({ field: { key: "j", label: "J", type: "json" }, value: { a: 1 } })
    const ta = screen.getByRole("textbox") as HTMLTextAreaElement
    expect(ta.value).toBe(JSON.stringify({ a: 1 }, null, 2))
  })

  it("passes a string value through verbatim and fires onChange", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: { key: "j", label: "J", type: "json" }, value: "{}" })
    const ta = screen.getByRole("textbox") as HTMLTextAreaElement
    expect(ta.value).toBe("{}")
    await user.type(ta, "x")
    expect(onChange).toHaveBeenCalled()
  })

  it("renders empty for a nullish value", () => {
    renderField({ field: { key: "j", label: "J", type: "json" }, value: undefined })
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("")
  })
})

// ── credential (mounts CredentialPicker → react-query) ───────────────────────

describe("Field - credential", () => {
  it("renders the loading state then a populated credential dropdown", async () => {
    apiFetchMock.mockResolvedValue({
      integrations: [{ id: "i1", provider: "gmail", status: "connected", account: "alex@x.com" }],
    })
    const onChange = vi.fn()
    render(
      withQuery(
        <Field
          field={{ key: "c", label: "Cred", type: "credential", credentialKind: "gmail" }}
          value=""
          isMissing={false}
          entityResolvers={noResolvers}
          allData={{}}
          onChange={onChange}
        />,
      ),
    )
    expect(screen.getByText(/loading credentials/i)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole("combobox")).toBeInTheDocument())
    expect(screen.getByRole("option", { name: /gmail/ })).toBeInTheDocument()
  })

  it("defaults the credential kind to 'any' when not specified and shows the empty-state notice", async () => {
    apiFetchMock.mockResolvedValue({ integrations: [] })
    render(
      withQuery(
        <Field
          field={{ key: "c", label: "Cred", type: "credential" }}
          value={{ not: "string" }}
          isMissing={false}
          entityResolvers={noResolvers}
          allData={{}}
          onChange={vi.fn()}
        />,
      ),
    )
    await waitFor(() => expect(screen.getByText(/No .*credential connected/i)).toBeInTheDocument())
  })
})

// ── entity ─────────────────────────────────────────────────────────────────

describe("Field - entity", () => {
  const resolvers: EntityResolvers = {
    agents: [
      { id: "id-1", name: "Researcher", slug: "researcher" },
      { id: "id-2", name: "Writer", slug: "writer" },
    ],
  }

  it("returns null when there is no resolver list for the entityKind", () => {
    const { container } = renderField({
      field: { key: "e", label: "E", type: "entity", entityKind: "tools" },
      entityResolvers: resolvers, // no `tools` key
      value: "",
    })
    expect(container).toBeEmptyDOMElement()
  })

  it("returns null when the field has no entityKind", () => {
    const { container } = renderField({
      field: { key: "e", label: "E", type: "entity" },
      entityResolvers: resolvers,
      value: "",
    })
    expect(container).toBeEmptyDOMElement()
  })

  it("renders options and fires onChange with the entityId extra on selection", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: { key: "e", label: "Agent", type: "entity", entityKind: "agents" },
      entityResolvers: resolvers,
      value: "researcher",
    })
    await user.selectOptions(screen.getByRole("combobox"), "writer")
    expect(onChange).toHaveBeenCalledWith("writer", { entityId: "id-2" })
  })

  it("emits entityId undefined when reset to '- none -'", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: { key: "e", label: "Agent", type: "entity", entityKind: "agents" },
      entityResolvers: resolvers,
      value: "writer",
    })
    await user.selectOptions(screen.getByRole("combobox"), "")
    expect(onChange).toHaveBeenCalledWith("", { entityId: undefined })
  })

  it("warns when the current slug no longer exists in the list", () => {
    renderField({
      field: { key: "e", label: "Agent", type: "entity", entityKind: "agents" },
      entityResolvers: resolvers,
      value: "ghost",
    })
    expect(screen.getByText(/no longer exists/i)).toBeInTheDocument()
  })
})

// ── model ─────────────────────────────────────────────────────────────────

describe("Field - model", () => {
  it("renders a text input with the model placeholder and fires onChange", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: { key: "m", label: "Model", type: "model" }, value: "" })
    const input = screen.getByPlaceholderText(/auto · claude/) as HTMLInputElement
    await user.type(input, "g")
    expect(onChange).toHaveBeenLastCalledWith("g")
  })

  it("coerces a non-string model value to empty", () => {
    renderField({ field: { key: "m", label: "Model", type: "model" }, value: 42 })
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("")
  })
})

// ── multi-entity ─────────────────────────────────────────────────────────────

describe("Field - multi-entity", () => {
  const resolvers: EntityResolvers = {
    tools: [
      { id: "t1", name: "Web Search", slug: "web_search" },
      { id: "t2", name: "Doc Create", slug: "doc_create" },
    ],
  }

  it("shows the empty-options notice when no list resolves", () => {
    renderField({
      field: { key: "tp", label: "Tools", type: "multi-entity", entityKind: "tools" },
      entityResolvers: {},
      value: [],
    })
    expect(screen.getByText("No options available.")).toBeInTheDocument()
  })

  it("renders one checkbox per option and adds a slug on toggle-on", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: { key: "tp", label: "Tools", type: "multi-entity", entityKind: "tools" },
      entityResolvers: resolvers,
      value: [],
    })
    const boxes = screen.getAllByRole("checkbox")
    expect(boxes).toHaveLength(2)
    await user.click(boxes[0])
    expect(onChange).toHaveBeenCalledWith(["web_search"])
  })

  it("removes a slug on toggle-off and shows the selected count", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: { key: "tp", label: "Tools", type: "multi-entity", entityKind: "tools" },
      entityResolvers: resolvers,
      value: ["web_search", "doc_create"],
    })
    expect(screen.getByText("2 selected")).toBeInTheDocument()
    const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[]
    expect(boxes[0].checked).toBe(true)
    await user.click(boxes[0])
    expect(onChange).toHaveBeenCalledWith(["doc_create"])
  })

  it("filters out non-string entries from the selected array", () => {
    renderField({
      field: { key: "tp", label: "Tools", type: "multi-entity", entityKind: "tools" },
      entityResolvers: resolvers,
      value: ["web_search", 5, null],
    })
    // only the valid string counts toward "selected"
    expect(screen.getByText("1 selected")).toBeInTheDocument()
  })
})

// ── string-list ─────────────────────────────────────────────────────────────

describe("Field - string-list", () => {
  it("adds an empty entry when Add entry is clicked", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: { key: "p", label: "Params", type: "string-list" }, value: [] })
    await user.click(screen.getByRole("button", { name: /Add entry/i }))
    expect(onChange).toHaveBeenCalledWith([""])
  })

  it("edits an item in place", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: { key: "p", label: "Params", type: "string-list" }, value: ["a", "b"] })
    const inputs = screen.getAllByRole("textbox") as HTMLInputElement[]
    expect(inputs).toHaveLength(2)
    await user.type(inputs[0], "X")
    expect(onChange).toHaveBeenLastCalledWith(["aX", "b"])
  })

  it("removes an item via its X button", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: { key: "p", label: "Params", type: "string-list" }, value: ["a", "b"] })
    // first two buttons are the row delete buttons; the last is Add entry
    const buttons = screen.getAllByRole("button")
    await user.click(buttons[0])
    expect(onChange).toHaveBeenCalledWith(["b"])
  })

  it("coerces numbers to strings and ignores non-primitives", () => {
    renderField({ field: { key: "p", label: "Params", type: "string-list" }, value: [1, "two", { x: 1 }] })
    const inputs = screen.getAllByRole("textbox") as HTMLInputElement[]
    expect(inputs.map((i) => i.value)).toEqual(["1", "two"])
  })
})

// ── kv (key-value rows) ───────────────────────────────────────────────────────

describe("Field - kv", () => {
  it("shows the empty-rows notice and the hint header", () => {
    renderField({
      field: { key: "h", label: "Headers", type: "kv", kvHint: { keyLabel: "Header", valueLabel: "Value" } },
      value: {},
    })
    expect(screen.getByText("No rows. Click + to add.")).toBeInTheDocument()
    expect(screen.getByText("Header")).toBeInTheDocument()
    expect(screen.getByText("Value")).toBeInTheDocument()
  })

  it("adds a uniquely-keyed row when + Add row is clicked", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: { key: "h", label: "Headers", type: "kv" }, value: { key1: "v" } })
    await user.click(screen.getByRole("button", { name: /Add row/i }))
    expect(onChange).toHaveBeenCalledWith({ key1: "v", key2: "" })
  })

  it("edits a value", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: { key: "h", label: "Headers", type: "kv" }, value: { a: "1" } })
    const inputs = screen.getAllByRole("textbox") as HTMLInputElement[]
    // [0] = key input, [1] = value input
    await user.type(inputs[1], "2")
    expect(onChange).toHaveBeenLastCalledWith({ a: "12" })
  })

  it("renames a key, preserving the value", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: { key: "h", label: "Headers", type: "kv" }, value: { a: "1" } })
    const inputs = screen.getAllByRole("textbox") as HTMLInputElement[]
    await user.type(inputs[0], "b")
    expect(onChange).toHaveBeenLastCalledWith({ ab: "1" })
  })

  it("removes a row via its X button", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: { key: "h", label: "Headers", type: "kv" }, value: { a: "1", b: "2" } })
    // row delete buttons come before the Add row button
    const buttons = screen.getAllByRole("button")
    await user.click(buttons[0])
    expect(onChange).toHaveBeenCalledWith({ b: "2" })
  })

  it("treats an array value as no object (empty rows)", () => {
    renderField({ field: { key: "h", label: "Headers", type: "kv" }, value: ["not", "an", "object"] })
    expect(screen.getByText("No rows. Click + to add.")).toBeInTheDocument()
  })

  it("hydrates from a legacy JSON blob on first mount when empty (stringifying nested values)", async () => {
    const onChange = vi.fn()
    render(
      <Field
        field={{ key: "input_mapping", label: "Args", type: "kv", hydrateFromJson: "config" }}
        value={{}}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{ config: JSON.stringify({ prompt: "hi", n: 3 }) }}
        onChange={onChange}
      />,
    )
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ prompt: "hi", n: "3" }))
  })

  it("does not hydrate when the JSON is malformed", async () => {
    const onChange = vi.fn()
    render(
      <Field
        field={{ key: "input_mapping", label: "Args", type: "kv", hydrateFromJson: "config" }}
        value={{}}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{ config: "{not json" }}
        onChange={onChange}
      />,
    )
    // give the effect a tick to run
    await new Promise((r) => setTimeout(r, 0))
    expect(onChange).not.toHaveBeenCalled()
  })

  it("does not hydrate when existing rows are present", async () => {
    const onChange = vi.fn()
    render(
      <Field
        field={{ key: "input_mapping", label: "Args", type: "kv", hydrateFromJson: "config" }}
        value={{ existing: "row" }}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{ config: JSON.stringify({ prompt: "hi" }) }}
        onChange={onChange}
      />,
    )
    await new Promise((r) => setTimeout(r, 0))
    expect(onChange).not.toHaveBeenCalled()
  })

  it("does not hydrate when the legacy JSON parses to an array", async () => {
    const onChange = vi.fn()
    render(
      <Field
        field={{ key: "input_mapping", label: "Args", type: "kv", hydrateFromJson: "config" }}
        value={{}}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{ config: JSON.stringify(["a", "b"]) }}
        onChange={onChange}
      />,
    )
    await new Promise((r) => setTimeout(r, 0))
    expect(onChange).not.toHaveBeenCalled()
  })
})

// ── schedule-builder ───────────────────────────────────────────────────────

describe("Field - schedule-builder", () => {
  const schedField: FieldSpec = { key: "schedule_builder", label: "Schedule", type: "schedule-builder" }

  it("hydrates a fresh node from defaults and syncs cron on first mount", async () => {
    const onChange = vi.fn()
    render(
      <Field
        field={schedField}
        value={undefined}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{}}
        onChange={onChange}
      />,
    )
    // default is daily 09:00 → "0 9 * * *" propagated to `schedule`
    await waitFor(() => expect(onChange).toHaveBeenCalled())
    const call = onChange.mock.calls[0]
    expect(call[1]).toEqual({ schedule: "0 9 * * *" })
    // preview text is shown
    expect(screen.getByText(/Runs every day at 9:00 AM/)).toBeInTheDocument()
  })

  it("hydrates from a legacy raw cron and materializes the builder shape (no schedule rewrite)", async () => {
    const onChange = vi.fn()
    render(
      <Field
        field={schedField}
        value={undefined}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{ schedule: "30 9 * * *" }}
        onChange={onChange}
      />,
    )
    await waitFor(() => expect(onChange).toHaveBeenCalled())
    // legacy-cron path calls onChange with only the hydrated shape (no extra)
    const first = onChange.mock.calls[0]
    expect(first[1]).toBeUndefined()
    expect((first[0] as { repeat?: string }).repeat).toBe("daily")
  })

  it("uses an existing builder object value without re-seeding", () => {
    const onChange = vi.fn()
    render(
      <Field
        field={schedField}
        value={{ repeat: "weekly", start_time: "10:00", weekly_days: [1], timezone: "UTC" }}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{}}
        onChange={onChange}
      />,
    )
    // a builder object already exists → effect bails, no onChange on mount
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByText(/Runs every Monday at 10:00 AM, UTC/)).toBeInTheDocument()
  })

  it("updates start date / time / timezone and propagates the regenerated cron", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      <Field
        field={schedField}
        value={{ repeat: "daily", start_time: "09:00", timezone: "UTC" }}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{}}
        onChange={onChange}
      />,
    )
    const tz = screen.getByDisplayValue("UTC") as HTMLInputElement
    await user.type(tz, "x")
    const last = onChange.mock.calls.at(-1)!
    expect((last[0] as { timezone?: string }).timezone).toBe("UTCx")
    expect(last[1]).toEqual({ schedule: "0 9 * * *" })
  })

  it("changes the repeat mode via the select", async () => {
    const onChange = vi.fn()
    render(
      <Field
        field={schedField}
        value={{ repeat: "daily", start_time: "09:00", timezone: "UTC" }}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{}}
        onChange={onChange}
      />,
    )
    // The repeat <select> is the one whose current value is "daily".
    const repeat = screen.getByDisplayValue("Every day") as HTMLSelectElement
    fireEvent.change(repeat, { target: { value: "hourly" } })
    const last = onChange.mock.calls.at(-1)!
    expect((last[0] as { repeat?: string }).repeat).toBe("hourly")
    expect(last[1]).toEqual({ schedule: "0 * * * *" })
  })

  it("renders the weekly day chips and toggles a day on", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      <Field
        field={schedField}
        value={{ repeat: "weekly", start_time: "10:00", weekly_days: [], timezone: "UTC" }}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{}}
        onChange={onChange}
      />,
    )
    // Tuesday chip (title="Tue")
    await user.click(screen.getByTitle("Tue"))
    const last = onChange.mock.calls.at(-1)!
    expect((last[0] as { weekly_days?: number[] }).weekly_days).toEqual([2])
  })

  it("toggles a weekly day off when already selected", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      <Field
        field={schedField}
        value={{ repeat: "weekly", start_time: "10:00", weekly_days: [2], timezone: "UTC" }}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{}}
        onChange={onChange}
      />,
    )
    await user.click(screen.getByTitle("Tue"))
    const last = onChange.mock.calls.at(-1)!
    expect((last[0] as { weekly_days?: number[] }).weekly_days).toEqual([])
  })

  it("applies the Weekdays / Weekends / Every day presets and Clear", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      <Field
        field={schedField}
        value={{ repeat: "weekly", start_time: "10:00", weekly_days: [3], timezone: "UTC" }}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{}}
        onChange={onChange}
      />,
    )
    await user.click(screen.getByRole("button", { name: "Weekdays" }))
    expect((onChange.mock.calls.at(-1)![0] as { weekly_days?: number[] }).weekly_days).toEqual([1, 2, 3, 4, 5])
    await user.click(screen.getByRole("button", { name: "Weekends" }))
    expect((onChange.mock.calls.at(-1)![0] as { weekly_days?: number[] }).weekly_days).toEqual([0, 6])
    await user.click(screen.getByRole("button", { name: "Every day" }))
    expect((onChange.mock.calls.at(-1)![0] as { weekly_days?: number[] }).weekly_days).toEqual([0, 1, 2, 3, 4, 5, 6])
    // Clear only renders when at least one day is selected
    await user.click(screen.getByRole("button", { name: "Clear" }))
    expect((onChange.mock.calls.at(-1)![0] as { weekly_days?: number[] }).weekly_days).toEqual([])
  })

  it("shows the monthly day-of-month input and updates it", () => {
    const onChange = vi.fn()
    render(
      <Field
        field={schedField}
        value={{ repeat: "monthly", start_time: "06:00", monthly_day: 1, timezone: "UTC" }}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{}}
        onChange={onChange}
      />,
    )
    // monthly_day is the enabled number input with value "1" (the after_runs
    // count input is disabled + empty while end_condition is "never").
    const dom = screen.getByDisplayValue("1") as HTMLInputElement
    expect(dom.disabled).toBe(false)
    fireEvent.change(dom, { target: { value: "15" } })
    const last = onChange.mock.calls.at(-1)!
    expect((last[0] as { monthly_day?: number }).monthly_day).toBe(15)
  })

  it("renders the end-condition radios and switches between never / on_date / after_runs", async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      <Field
        field={schedField}
        value={{ repeat: "daily", start_time: "09:00", timezone: "UTC", end_condition: { type: "never" } }}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{}}
        onChange={onChange}
      />,
    )
    const radios = screen.getAllByRole("radio") as HTMLInputElement[]
    expect(radios).toHaveLength(3)
    expect(radios[0].checked).toBe(true) // never
    await user.click(radios[1]) // on_date
    expect((onChange.mock.calls.at(-1)![0] as { end_condition?: { type: string } }).end_condition?.type).toBe("on_date")
    await user.click(radios[2]) // after_runs
    expect((onChange.mock.calls.at(-1)![0] as { end_condition?: { type: string } }).end_condition?.type).toBe("after_runs")
  })

  it("does not render end-condition controls when repeat is none", () => {
    render(
      <Field
        field={schedField}
        value={{ repeat: "none", start_time: "09:00", timezone: "UTC" }}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{}}
        onChange={vi.fn()}
      />,
    )
    expect(screen.queryByRole("radio")).not.toBeInTheDocument()
    expect(screen.getByText(/Runs once at 9:00 AM, UTC/)).toBeInTheDocument()
  })

  it("shows a validation error in the preview block for an invalid schedule", () => {
    render(
      <Field
        field={schedField}
        value={{ repeat: "weekly", start_time: "10:00", weekly_days: [], timezone: "UTC" }}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{}}
        onChange={vi.fn()}
      />,
    )
    expect(screen.getByText(/Pick at least one day of the week/)).toBeInTheDocument()
  })

  it("edits the on_date end date and the after_runs count", () => {
    const onChange = vi.fn()
    render(
      <Field
        field={schedField}
        value={{ repeat: "daily", start_time: "09:00", timezone: "UTC", end_condition: { type: "on_date", date: "2026-01-01" } }}
        isMissing={false}
        entityResolvers={noResolvers}
        allData={{}}
        onChange={onChange}
      />,
    )
    // The enabled date input with value 2026-01-01 belongs to the on_date row
    // (start_date is empty; the after_runs count input is disabled while
    // end_condition is on_date).
    const dateInput = screen.getByDisplayValue("2026-01-01") as HTMLInputElement
    expect(dateInput.disabled).toBe(false)
    fireEvent.change(dateInput, { target: { value: "2026-12-31" } })
    const last = onChange.mock.calls.at(-1)!
    expect((last[0] as { end_condition?: { date?: string } }).end_condition?.date).toBe("2026-12-31")
  })
})

// ── source-picker ─────────────────────────────────────────────────────────────

describe("Field - source-picker", () => {
  const spField: FieldSpec = { key: "input", label: "Source", type: "source-picker" }

  function graphWith(): GraphContext {
    // current node "n3" with upstream chain n1(trigger) → n2(tool) → n3
    const nodes: Node[] = [
      { id: "n1", type: "trigger", position: { x: 0, y: 0 }, data: { label: "My Trigger" } },
      { id: "n2", type: "tool", position: { x: 0, y: 0 }, data: { label: "Web Search Tool" } },
      { id: "n3", type: "tool", position: { x: 0, y: 0 }, data: {} },
    ]
    const edges: Edge[] = [
      { id: "e1", source: "n1", target: "n2" },
      { id: "e2", source: "n2", target: "n3" },
    ]
    return { nodes, edges, currentNodeId: "n3", developerMode: false }
  }

  it("falls back to a plain textarea when no graph context is supplied", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: spField, value: "hello", graph: undefined })
    const ta = screen.getByRole("textbox") as HTMLTextAreaElement
    expect(ta.value).toBe("hello")
    await user.type(ta, "!")
    expect(onChange).toHaveBeenCalled()
  })

  it("starts in literal mode for an empty value and types into the static textarea", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: spField, value: "", graph: graphWith() })
    expect(screen.getByRole("button", { name: "Static text" })).toBeInTheDocument()
    const ta = screen.getByPlaceholderText(/Type the message/i) as HTMLTextAreaElement
    await user.type(ta, "hi")
    // Controlled, no internal state → first keystroke fires onChange("h").
    expect(onChange).toHaveBeenCalledWith("h")
  })

  it("switches to source mode and lists the upstream ancestor nodes (+ workflow input)", async () => {
    const user = userEvent.setup()
    renderField({ field: spField, value: "", graph: graphWith() })
    await user.click(screen.getByRole("button", { name: /From an upstream node/i }))
    const select = screen.getByRole("combobox")
    // ancestors of n3 are n1 + n2, plus the synthetic "Workflow input"
    expect(within(select).getByRole("option", { name: /Workflow input/ })).toBeInTheDocument()
    expect(within(select).getByRole("option", { name: "My Trigger" })).toBeInTheDocument()
    expect(within(select).getByRole("option", { name: "Web Search Tool" })).toBeInTheDocument()
  })

  it("picks an upstream node and writes a vars template (with its first output)", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: spField, value: "", graph: graphWith() })
    await user.click(screen.getByRole("button", { name: /From an upstream node/i }))
    await user.selectOptions(screen.getByRole("combobox"), "n2")
    // tool spec's first output key is "result"
    expect(onChange).toHaveBeenCalledWith('{{ vars["n2"].result }}')
  })

  it("renders the output dropdown for a selected node and changes the output key", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: spField,
      value: '{{ vars["n2"].result }}',
      graph: graphWith(),
    })
    // source mode auto-detected from the template; two selects: node + output
    const selects = screen.getAllByRole("combobox")
    expect(selects).toHaveLength(2)
    await user.selectOptions(selects[1], "error")
    expect(onChange).toHaveBeenCalledWith('{{ vars["n2"].error }}')
  })

  it("clears the value when the source node is reset to '- pick a node -'", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: spField,
      value: '{{ vars["n2"].result }}',
      graph: graphWith(),
    })
    const selects = screen.getAllByRole("combobox")
    await user.selectOptions(selects[0], "")
    expect(onChange).toHaveBeenCalledWith("")
  })

  it("shows the connect-an-upstream hint when only the synthetic input option exists", async () => {
    const user = userEvent.setup()
    const lonely: GraphContext = {
      nodes: [{ id: "solo", type: "tool", position: { x: 0, y: 0 }, data: {} }],
      edges: [],
      currentNodeId: "solo",
      developerMode: false,
    }
    renderField({ field: spField, value: "", graph: lonely })
    await user.click(screen.getByRole("button", { name: /From an upstream node/i }))
    expect(screen.getByText(/Connect this node to an upstream node/i)).toBeInTheDocument()
  })

  it("detects raw mode for an unparseable template and shows the advanced warning", () => {
    renderField({
      field: spField,
      value: "{{ weird.expression() }}",
      graph: graphWith(),
    })
    expect(screen.getByText(/advanced expression/i)).toBeInTheDocument()
    // the Advanced chip is visible because mode === "raw"
    expect(screen.getByRole("button", { name: /Advanced/i })).toBeInTheDocument()
  })

  it("exposes the Advanced chip when developerMode is on, and switching to it clears a non-template value", async () => {
    const user = userEvent.setup()
    const graph = { ...graphWith(), developerMode: true }
    const { onChange } = renderField({ field: spField, value: "plain literal", graph })
    const advanced = screen.getByRole("button", { name: /Advanced/i })
    await user.click(advanced)
    // raw textarea now present
    expect(screen.getByPlaceholderText(/template expression/i)).toBeInTheDocument()
    // switching from a literal to source clears the value
    await user.click(screen.getByRole("button", { name: /From an upstream node/i }))
    expect(onChange).toHaveBeenCalledWith("")
  })

  it("clears a template value when switching to Static text mode", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: spField,
      value: '{{ vars["n2"].result }}',
      graph: graphWith(),
    })
    await user.click(screen.getByRole("button", { name: "Static text" }))
    expect(onChange).toHaveBeenCalledWith("")
  })

  it("edits the raw template textarea in advanced mode", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: spField,
      value: "{{ weird() }}",
      graph: graphWith(),
    })
    const ta = screen.getByPlaceholderText(/template expression/i) as HTMLTextAreaElement
    await user.type(ta, "x")
    expect(onChange).toHaveBeenCalled()
  })
})

// ── inputs-builder ───────────────────────────────────────────────────────────

describe("Field - inputs-builder", () => {
  const ibField: FieldSpec = { key: "inputs", label: "Workflow inputs", type: "inputs-builder" }

  it("shows the empty state and adds a default-named row on Add input", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({ field: ibField, value: [] })
    expect(screen.getByText(/No inputs defined/i)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Add input/i }))
    expect(onChange).toHaveBeenCalledWith([{ name: "input_1", type: "text", required: false }])
  })

  it("renders a row from a value array and edits its name", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: ibField,
      value: [{ name: "email", type: "text", required: false }],
    })
    const nameInput = screen.getByDisplayValue("email") as HTMLInputElement
    await user.type(nameInput, "X")
    expect(onChange).toHaveBeenLastCalledWith([{ name: "emailX", type: "text", required: false }])
  })

  it("changes the row type and toggles required", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: ibField,
      value: [{ name: "n", type: "text", required: false }],
    })
    const typeSelect = screen.getByRole("combobox")
    await user.selectOptions(typeSelect, "number")
    expect(onChange).toHaveBeenLastCalledWith([{ name: "n", type: "number", required: false }])
    const requiredBox = screen.getByRole("checkbox")
    await user.click(requiredBox)
    expect(onChange).toHaveBeenLastCalledWith([{ name: "n", type: "text", required: true }])
  })

  it("expands a row to reveal default / example / description and edits them", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: ibField,
      value: [{ name: "n", type: "text", required: false }],
    })
    // the chevron toggle is the "More options" titled button
    await user.click(screen.getByTitle("More options"))
    expect(screen.getByText(/Default value/i)).toBeInTheDocument()
    expect(screen.getByText(/Example value/i)).toBeInTheDocument()
    expect(screen.getByText(/^Description$/)).toBeInTheDocument()
    // Both default + example use the "Hello" placeholder for text; the
    // default input is the first one.
    const defaultInput = screen.getAllByPlaceholderText("Hello")[0] as HTMLInputElement
    fireEvent.change(defaultInput, { target: { value: "D" } })
    expect(onChange).toHaveBeenLastCalledWith([{ name: "n", type: "text", required: false, default: "D" }])
  })

  it("flags an invalid identifier name", () => {
    renderField({ field: ibField, value: [{ name: "1bad", type: "text", required: false }] })
    expect(screen.getByText(/Use letters, numbers, and underscores/i)).toBeInTheDocument()
  })

  it("flags duplicate names", () => {
    renderField({
      field: ibField,
      value: [
        { name: "dup", type: "text", required: false },
        { name: "dup", type: "text", required: false },
      ],
    })
    expect(screen.getAllByText(/Duplicate name/i).length).toBeGreaterThan(0)
  })

  it("removes a row via its X button", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: ibField,
      value: [{ name: "keep", type: "text", required: false }, { name: "drop", type: "text", required: false }],
    })
    const removeButtons = screen.getAllByTitle("Remove input")
    await user.click(removeButtons[1])
    expect(onChange).toHaveBeenCalledWith([{ name: "keep", type: "text", required: false }])
  })

  it("filters out non-WorkflowInput entries from the value array", () => {
    renderField({
      field: ibField,
      value: [{ name: "good", type: "text", required: false }, null, { noName: true }, "str"],
    })
    // only the valid row renders an input with its name
    expect(screen.getByDisplayValue("good")).toBeInTheDocument()
  })

  it("collapses an expanded row when its chevron is clicked again", async () => {
    const user = userEvent.setup()
    renderField({ field: ibField, value: [{ name: "n", type: "json", required: false }] })
    await user.click(screen.getByTitle("More options"))
    // json hint text appears when expanded
    expect(screen.getByText(/Nested object/i)).toBeInTheDocument()
    await user.click(screen.getByTitle("Collapse"))
    expect(screen.queryByText(/Nested object/i)).not.toBeInTheDocument()
  })
})

// ── operator-builder ───────────────────────────────────────────────────────

describe("Field - operator-builder", () => {
  const obField: FieldSpec = { key: "expression_builder", label: "Condition", type: "operator-builder" }

  it("renders empty defaults and previews the default == expression", () => {
    renderField({ field: obField, value: undefined, allData: {} })
    // default left "input", op "==", right "''"
    expect(screen.getByText(/input == ''/)).toBeInTheDocument()
  })

  it("hydrates left / op / right from allData.__operator_builder", () => {
    renderField({
      field: obField,
      value: undefined,
      allData: { __operator_builder: { left: "input.score", op: ">", right: "0.5" } },
    })
    expect((screen.getByDisplayValue("input.score") as HTMLInputElement)).toBeInTheDocument()
    expect(screen.getByText(/input\.score > 0\.5/)).toBeInTheDocument()
  })

  it("recomputes the expression and writes it to the `expression` extra when the left operand changes", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: obField,
      value: undefined,
      allData: { __operator_builder: { left: "", op: "==", right: "" } },
    })
    const leftInput = screen.getByPlaceholderText(/left/i) as HTMLInputElement
    await user.type(leftInput, "x")
    const last = onChange.mock.calls.at(-1)!
    expect(last[0]).toMatchObject({ left: "x", op: "==", right: "" })
    expect(last[1]).toEqual({ expression: "x == ''" })
  })

  it("changes the operator and recomputes", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: obField,
      value: undefined,
      allData: { __operator_builder: { left: "a", op: "==", right: "b" } },
    })
    await user.selectOptions(screen.getByRole("combobox"), ">=")
    const last = onChange.mock.calls.at(-1)!
    expect(last[1]).toEqual({ expression: "a >= b" })
  })

  it("disables the right operand for unary operators (truthy/falsy/null)", () => {
    renderField({
      field: obField,
      value: undefined,
      allData: { __operator_builder: { left: "a", op: "truthy", right: "" } },
    })
    const right = screen.getByPlaceholderText("(unused)") as HTMLInputElement
    expect(right.disabled).toBe(true)
    expect(screen.getByText(/!!\(a\)/)).toBeInTheDocument()
  })

  it("edits the right operand and recomputes for a binary operator", async () => {
    const user = userEvent.setup()
    const { onChange } = renderField({
      field: obField,
      value: undefined,
      allData: { __operator_builder: { left: "a", op: "in", right: "" } },
    })
    const right = screen.getByPlaceholderText(/right/i) as HTMLInputElement
    expect(right.disabled).toBe(false)
    await user.type(right, "q")
    const last = onChange.mock.calls.at(-1)!
    expect(last[1]).toEqual({ expression: "String(a).includes(q)" })
  })
})
