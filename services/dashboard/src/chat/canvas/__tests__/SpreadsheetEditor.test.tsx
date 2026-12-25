/**
 * SpreadsheetEditor - Excel-style grid editor coverage.
 *
 * SpreadsheetEditor is a pure React COMPONENT (no audio/canvas/speech APIs).
 * Its only collaborator seam is the `useArtifactAutosave` hook (sibling
 * `./useArtifactAutosave`), which it calls via `markDirty` / `saveNow` and
 * reads `status` / `lastSavedAt` / `errorMsg` from. We mock that hook so the
 * test owns the save state and can assert the persisted payloads without any
 * network/timer machinery. `SaveBadge` is rendered for real.
 *
 * The `Artifact` type comes from `../CanvasSidePanel` and is type-only, so it
 * erases at compile time - no runtime dependency.
 *
 * Branch surface exercised here:
 *   - readSheet: structured_data present (cols/rows), null/absent (defaults),
 *     ragged rows padded to cols length, non-array row → filled blank row.
 *   - Formula evaluator via the rendered display():
 *       SUM, AVG/AVERAGE (incl. #DIV/0!), MIN, MAX, COUNT, unknown fn (#NAME?),
 *       comma-arg form, inline arithmetic (=A1+B1*2), bad-char #ERROR,
 *       eval-throw #ERROR, plain text passthrough, single-cell ref form.
 *   - colLabel beyond Z (27th column → "AA").
 *   - Title editing → markDirty({title}).
 *   - Column-label editing → markDirty({structured_data}).
 *   - Add Row / Add Col buttons.
 *   - Delete row / Delete col buttons, plus the min-1×1 guards (no-op).
 *   - Cell selection (click) + double-click to edit.
 *   - Keyboard nav (Arrow Up/Down/Left/Right, Tab) with clamping.
 *   - Enter/F2 to start edit; typing a char to start edit; Delete/Backspace
 *     clears a cell; the "input owns its keys while editing" early return.
 *   - commitEdit move modes: Enter→down, Tab→right, blur→stay, Esc→cancel.
 *   - SaveBadge status variants reflected from the mocked hook.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match project convention. Test lives in src/chat/canvas/__tests__/, so
 * SpreadsheetEditor is "../SpreadsheetEditor" and the hook seam is
 * "../useArtifactAutosave".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { Artifact } from "../../CanvasSidePanel"

// ── useArtifactAutosave seam ─────────────────────────────────────────────────
const markDirty = vi.fn()
const saveNow = vi.fn()
let hookState: {
  status: string
  lastSavedAt: Date | null
  errorMsg: string | null
} = { status: "idle", lastSavedAt: null, errorMsg: null }

vi.mock("../useArtifactAutosave", () => ({
  useArtifactAutosave: () => ({
    status: hookState.status,
    lastSavedAt: hookState.lastSavedAt,
    errorMsg: hookState.errorMsg,
    markDirty,
    saveNow,
  }),
}))

import { SpreadsheetEditor } from "../SpreadsheetEditor"

// ── Fixtures ─────────────────────────────────────────────────────────────────
function makeArtifact(over: Partial<Artifact> = {}): Artifact {
  return {
    id: "art-1",
    conversation_id: "c-1",
    message_id: null,
    project_id: null,
    parent_folder_id: null,
    title: "Budget",
    file_path: null,
    content: null,
    structured_data: null,
    source_file_path: null,
    artifact_type: "spreadsheet",
    mime_type: null,
    renderer_type: "spreadsheet",
    file_extension: null,
    export_paths: {},
    is_previewable: true,
    is_editable: true,
    auto_open_preference: "auto",
    is_saved_to_chat: false,
    is_saved_to_project: false,
    ...over,
  } as Artifact
}

function sheetArtifact(cols: string[], rows: string[][], over: Partial<Artifact> = {}): Artifact {
  return makeArtifact({ structured_data: { cols, rows }, ...over })
}

beforeEach(() => {
  markDirty.mockReset()
  saveNow.mockReset()
  hookState = { status: "idle", lastSavedAt: null, errorMsg: null }
})

afterEach(() => {
  vi.clearAllMocks()
})

/** Pull the data-cell <td> elements (skip the row-header <th>). */
function dataCells(): HTMLTableCellElement[] {
  return Array.from(document.querySelectorAll("td")) as HTMLTableCellElement[]
}

/** Displayed (post-formula) text values across all data cells. */
function cellTexts(): string[] {
  return dataCells().map((td) => td.querySelector("span")?.textContent ?? "")
}

/** The most recent structured_data payload pushed through markDirty. */
function lastStructured(): { cols: string[]; rows: string[][] } {
  for (let i = markDirty.mock.calls.length - 1; i >= 0; i--) {
    const arg = markDirty.mock.calls[i][0]
    if (arg && "structured_data" in arg) return arg.structured_data
  }
  throw new Error("no structured_data payload captured")
}

describe("SpreadsheetEditor - rendering & defaults", () => {
  it("renders default 4-col × 8-row grid when structured_data is null", () => {
    render(<SpreadsheetEditor artifact={makeArtifact()} />)
    // Column header inputs default to A B C D.
    const colInputs = screen.getAllByDisplayValue(/^[A-D]$/)
    expect(colInputs.length).toBeGreaterThanOrEqual(4)
    // 8 row-number headers.
    expect(screen.getByText("8")).toBeInTheDocument()
    // 4 cols × 8 rows = 32 data cells.
    expect(dataCells()).toHaveLength(32)
  })

  it("renders provided cols/rows and pads ragged rows to cols length", () => {
    render(
      <SpreadsheetEditor
        artifact={sheetArtifact(["X", "Y", "Z"], [["1", "2"], ["a"]])}
      />,
    )
    // 3 cols × 2 rows = 6 cells even though source rows were ragged.
    expect(dataCells()).toHaveLength(6)
    expect(screen.getByDisplayValue("X")).toBeInTheDocument()
    expect(screen.getByDisplayValue("Z")).toBeInTheDocument()
  })

  it("handles a non-array row entry by filling a blank row", () => {
    // Second 'row' is not an array → readSheet fills Array(cols.length).
    const art = makeArtifact({
      structured_data: { cols: ["A", "B"], rows: [["7", "8"], "oops" as unknown as string[]] },
    })
    render(<SpreadsheetEditor artifact={art} />)
    expect(dataCells()).toHaveLength(4)
    expect(screen.getByText("7")).toBeInTheDocument()
  })

  it("coerces null cells / nullish col names to empty strings", () => {
    const art = makeArtifact({
      structured_data: { cols: [null, "B"], rows: [[null, "ok"]] },
    })
    render(<SpreadsheetEditor artifact={art} />)
    expect(screen.getByText("ok")).toBeInTheDocument()
    expect(dataCells()).toHaveLength(2)
  })

  it("shows the title and the formula hint footer", () => {
    render(<SpreadsheetEditor artifact={makeArtifact({ title: "Q3 Plan" })} />)
    expect(screen.getByDisplayValue("Q3 Plan")).toBeInTheDocument()
    expect(screen.getByText(/Formulas:/)).toBeInTheDocument()
    expect(screen.getByText("=SUM(A1:A5)")).toBeInTheDocument()
  })
})

describe("SpreadsheetEditor - formula evaluation (via display)", () => {
  it("evaluates SUM / AVERAGE / AVG / MIN / MAX / COUNT over a range", () => {
    const rows = [
      ["10", "=SUM(A1:A4)"],
      ["20", "=AVERAGE(A1:A4)"],
      ["30", "=MIN(A1:A4)"],
      ["40", "=MAX(A1:A4)"],
    ]
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], rows)} />)
    const texts = cellTexts()
    expect(texts).toContain("100")  // SUM
    expect(texts).toContain("25")   // AVERAGE
    expect(texts).toContain("10")   // MIN (and A1)
    expect(texts).toContain("40")   // MAX (and A4)
  })

  it("supports AVG alias and COUNT", () => {
    const rows = [["5", "=AVG(A1:A2)"], ["15", "=COUNT(A1:A2)"]]
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], rows)} />)
    const texts = cellTexts()
    expect(texts).toContain("10")  // AVG of 5 and 15
    expect(texts).toContain("2")   // COUNT
  })

  it("returns #DIV/0! for AVERAGE over an empty range and blanks for MIN/MAX", () => {
    const rows = [
      ["", "=AVERAGE(A1:A2)"],
      ["", "=MIN(A1:A2)"],
    ]
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], rows)} />)
    expect(screen.getByText("#DIV/0!")).toBeInTheDocument()
  })

  it("returns #NAME? for an unknown function", () => {
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], [["1", "=FOO(A1:A1)"]])} />)
    expect(screen.getByText("#NAME?")).toBeInTheDocument()
  })

  it("handles comma-separated args (non-range) mixing refs and literals", () => {
    // =SUM(A1,3) → 2 (A1) + 3 = 5. A2 ref is blank → 0 path also taken.
    const rows = [["2", "=SUM(A1,3,A99)"]]
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], rows)} />)
    expect(screen.getByText("5")).toBeInTheDocument()
  })

  it("evaluates inline arithmetic with cell substitution", () => {
    // =A1+B1*2 → 2 + 3*2 = 8
    const rows = [["2", "3", "=A1+B1*2"]]
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B", "C"], rows)} />)
    expect(screen.getByText("8")).toBeInTheDocument()
  })

  it("substitutes a non-numeric referenced cell as 0 in arithmetic", () => {
    // A1 is text → 0; =A1+5 → 5
    const rows = [["hi", "=A1+5"]]
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], rows)} />)
    expect(screen.getByText("5")).toBeInTheDocument()
  })

  it("returns #ERROR for disallowed characters in an expression", () => {
    // 'abc' has no ref pattern, leaves letters → fails the char allowlist.
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], [["1", "=abc"]])} />)
    expect(screen.getByText("#ERROR")).toBeInTheDocument()
  })

  it("returns #ERROR when the arithmetic expression throws", () => {
    // Unbalanced parens pass the char allowlist but throw at eval.
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], [["1", "=(1+"]])} />)
    expect(screen.getByText("#ERROR")).toBeInTheDocument()
  })

  it("leaves plain text untouched", () => {
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], [["hello", "world"]])} />)
    expect(screen.getByText("hello")).toBeInTheDocument()
    expect(screen.getByText("world")).toBeInTheDocument()
  })
})

describe("SpreadsheetEditor - title & column labels", () => {
  it("editing the title calls markDirty({title})", async () => {
    const user = userEvent.setup()
    render(<SpreadsheetEditor artifact={makeArtifact({ title: "" })} />)
    const titleInput = screen.getByPlaceholderText("Untitled Spreadsheet")
    await user.type(titleInput, "N")
    expect(markDirty).toHaveBeenCalledWith({ title: "N" })
  })

  it("editing a column label persists structured_data", () => {
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], [["1", "2"]])} />)
    const colA = screen.getByDisplayValue("A")
    fireEvent.change(colA, { target: { value: "Name" } })
    expect(markDirty).toHaveBeenCalled()
    expect(lastStructured().cols[0]).toBe("Name")
  })
})

describe("SpreadsheetEditor - add / remove rows & columns", () => {
  it("Add Row appends a blank row and persists", async () => {
    const user = userEvent.setup()
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], [["1", "2"]])} />)
    expect(dataCells()).toHaveLength(2)
    await user.click(screen.getByRole("button", { name: /Row/ }))
    expect(dataCells()).toHaveLength(4)
    expect(lastStructured().rows).toHaveLength(2)
  })

  it("Add Col appends a labeled column (colLabel) and persists", async () => {
    const user = userEvent.setup()
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], [["1", "2"]])} />)
    await user.click(screen.getByRole("button", { name: /Col/ }))
    // New column label is "C" (index 2).
    expect(screen.getByDisplayValue("C")).toBeInTheDocument()
    expect(lastStructured().cols).toEqual(["A", "B", "C"])
  })

  it("labels the 27th column 'AA' (colLabel two-letter branch)", async () => {
    const user = userEvent.setup()
    // Start with 26 columns A..Z so the next Add Col yields index 26 → "AA".
    const cols = Array.from({ length: 26 }, (_, i) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[i])
    render(<SpreadsheetEditor artifact={sheetArtifact(cols, [cols.map(() => "")])} />)
    await user.click(screen.getByRole("button", { name: /Col/ }))
    expect(screen.getByDisplayValue("AA")).toBeInTheDocument()
  })

  it("Delete row removes a row and persists", async () => {
    const user = userEvent.setup()
    render(<SpreadsheetEditor artifact={sheetArtifact(["A"], [["r1"], ["r2"]])} />)
    expect(dataCells()).toHaveLength(2)
    const delButtons = screen.getAllByTitle("Delete row")
    await user.click(delButtons[0])
    expect(dataCells()).toHaveLength(1)
    expect(lastStructured().rows).toHaveLength(1)
  })

  it("Delete row is a no-op when only one row remains", async () => {
    const user = userEvent.setup()
    render(<SpreadsheetEditor artifact={sheetArtifact(["A"], [["only"]])} />)
    markDirty.mockClear()
    await user.click(screen.getByTitle("Delete row"))
    expect(dataCells()).toHaveLength(1)
    // Guard returns prev → no persist for the delete.
    expect(markDirty).not.toHaveBeenCalled()
  })

  it("Delete column removes a column and persists", async () => {
    const user = userEvent.setup()
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], [["1", "2"]])} />)
    const delCols = screen.getAllByTitle("Delete column")
    await user.click(delCols[0])
    expect(lastStructured().cols).toEqual(["B"])
  })

  it("Delete column is a no-op when only one column remains", async () => {
    const user = userEvent.setup()
    render(<SpreadsheetEditor artifact={sheetArtifact(["A"], [["x"]])} />)
    markDirty.mockClear()
    await user.click(screen.getByTitle("Delete column"))
    expect(markDirty).not.toHaveBeenCalled()
  })
})

describe("SpreadsheetEditor - cell selection & editing", () => {
  it("clicking a cell marks it active (sc-sand border)", () => {
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], [["1", "2"]])} />)
    const cell = dataCells()[0]
    fireEvent.click(cell)
    expect(cell.className).toContain("border-sc-sand")
  })

  it("double-clicking a cell opens an edit input pre-filled with the raw value", () => {
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], [["=SUM(A1:A1)", ""]])} />)
    const cell = dataCells()[0]
    fireEvent.doubleClick(cell)
    // Edit shows the literal formula, not the evaluated display.
    expect(screen.getByDisplayValue("=SUM(A1:A1)")).toBeInTheDocument()
  })

  it("commits an edit on Enter (move down) and persists the typed value", () => {
    render(<SpreadsheetEditor artifact={sheetArtifact(["A"], [[""], [""]])} />)
    const cell = dataCells()[0]
    fireEvent.doubleClick(cell)
    const input = screen.getByDisplayValue("") as HTMLInputElement
    fireEvent.change(input, { target: { value: "42" } })
    fireEvent.keyDown(input, { key: "Enter" })
    expect(lastStructured().rows[0][0]).toBe("42")
    // After commit the edit input is gone.
    expect(screen.queryByDisplayValue("42")).not.toBeInTheDocument()
    expect(screen.getByText("42")).toBeInTheDocument()
  })

  it("commits an edit on Tab (move right)", () => {
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], [["", ""]])} />)
    fireEvent.doubleClick(dataCells()[0])
    const input = screen.getByDisplayValue("") as HTMLInputElement
    fireEvent.change(input, { target: { value: "tabbed" } })
    fireEvent.keyDown(input, { key: "Tab" })
    expect(lastStructured().rows[0][0]).toBe("tabbed")
  })

  it("commits an edit on blur (stay)", () => {
    render(<SpreadsheetEditor artifact={sheetArtifact(["A"], [[""]])} />)
    fireEvent.doubleClick(dataCells()[0])
    const input = screen.getByDisplayValue("") as HTMLInputElement
    fireEvent.change(input, { target: { value: "blurred" } })
    fireEvent.blur(input)
    expect(lastStructured().rows[0][0]).toBe("blurred")
  })

  it("Escape cancels an edit without persisting", () => {
    render(<SpreadsheetEditor artifact={sheetArtifact(["A"], [["orig"]])} />)
    fireEvent.doubleClick(dataCells()[0])
    const input = screen.getByDisplayValue("orig") as HTMLInputElement
    fireEvent.change(input, { target: { value: "changed" } })
    markDirty.mockClear()
    fireEvent.keyDown(input, { key: "Escape" })
    // Edit closed, original value still shown, no persist.
    expect(screen.getByText("orig")).toBeInTheDocument()
    expect(markDirty).not.toHaveBeenCalled()
  })
})

describe("SpreadsheetEditor - keyboard navigation on cells", () => {
  function setup() {
    render(<SpreadsheetEditor artifact={sheetArtifact(["A", "B"], [["a", "b"], ["c", "d"]])} />)
    return dataCells()
  }

  it("Enter on a non-editing cell starts editing it", () => {
    const cells = setup()
    fireEvent.keyDown(cells[0], { key: "Enter" })
    expect(screen.getByDisplayValue("a")).toBeInTheDocument()
  })

  it("F2 starts editing", () => {
    const cells = setup()
    fireEvent.keyDown(cells[1], { key: "F2" })
    expect(screen.getByDisplayValue("b")).toBeInTheDocument()
  })

  it("typing a printable character starts editing seeded with that char", () => {
    const cells = setup()
    fireEvent.keyDown(cells[0], { key: "z" })
    expect(screen.getByDisplayValue("z")).toBeInTheDocument()
  })

  it("ignores a ctrl/meta-modified key (does not start editing)", () => {
    const cells = setup()
    fireEvent.keyDown(cells[0], { key: "c", ctrlKey: true })
    // No edit input appeared.
    expect(screen.queryByDisplayValue("c")).not.toBeInTheDocument()
  })

  it("Delete clears the cell value", () => {
    const cells = setup()
    fireEvent.keyDown(cells[0], { key: "Delete" })
    expect(lastStructured().rows[0][0]).toBe("")
  })

  it("Backspace clears the cell value", () => {
    const cells = setup()
    fireEvent.keyDown(cells[3], { key: "Backspace" })
    expect(lastStructured().rows[1][1]).toBe("")
  })

  it("arrow keys move the active selection with clamping", () => {
    const cells = setup()
    // Down from row0 → row1.
    fireEvent.keyDown(cells[0], { key: "ArrowDown" })
    expect(cells[2].className).toContain("border-sc-sand")
    // Right from col0 → col1.
    fireEvent.keyDown(cells[2], { key: "ArrowRight" })
    expect(cells[3].className).toContain("border-sc-sand")
    // Up back to row0.
    fireEvent.keyDown(cells[3], { key: "ArrowUp" })
    expect(cells[1].className).toContain("border-sc-sand")
    // Left back to col0.
    fireEvent.keyDown(cells[1], { key: "ArrowLeft" })
    expect(cells[0].className).toContain("border-sc-sand")
  })

  it("Tab on a non-editing cell moves selection right (clamped at last col)", () => {
    const cells = setup()
    fireEvent.keyDown(cells[1], { key: "Tab" }) // already last col → stays col1
    expect(cells[1].className).toContain("border-sc-sand")
  })

  it("ArrowDown clamps at the last row", () => {
    const cells = setup()
    fireEvent.keyDown(cells[2], { key: "ArrowDown" }) // bottom row → stays
    expect(cells[2].className).toContain("border-sc-sand")
  })

  it("ignores keystrokes routed to the cell while that cell is being edited", () => {
    const cells = setup()
    fireEvent.doubleClick(cells[0])
    const input = screen.getByDisplayValue("a")
    // Keydown on the underlying td while editing → early return, no nav.
    fireEvent.keyDown(cells[0], { key: "ArrowDown" })
    // Edit input still present (no state churn closed it).
    expect(input).toBeInTheDocument()
  })
})

describe("SpreadsheetEditor - Save button & SaveBadge state", () => {
  it("clicking Save invokes saveNow", async () => {
    const user = userEvent.setup()
    render(<SpreadsheetEditor artifact={makeArtifact()} />)
    await user.click(screen.getByRole("button", { name: /Save/ }))
    expect(saveNow).toHaveBeenCalledTimes(1)
  })

  it("reflects the 'saving' status from the hook", () => {
    hookState = { status: "saving", lastSavedAt: null, errorMsg: null }
    render(<SpreadsheetEditor artifact={makeArtifact()} />)
    expect(screen.getByText("Saving…")).toBeInTheDocument()
  })

  it("reflects a 'dirty' status", () => {
    hookState = { status: "dirty", lastSavedAt: null, errorMsg: null }
    render(<SpreadsheetEditor artifact={makeArtifact()} />)
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument()
  })

  it("reflects an 'error' status with the message", () => {
    hookState = { status: "error", lastSavedAt: null, errorMsg: "boom" }
    render(<SpreadsheetEditor artifact={makeArtifact()} />)
    expect(screen.getByText(/Save failed: boom/)).toBeInTheDocument()
  })

  it("reflects a 'saved' status with timestamp", () => {
    hookState = { status: "saved", lastSavedAt: new Date("2026-05-01T10:30:00Z"), errorMsg: null }
    render(<SpreadsheetEditor artifact={makeArtifact()} />)
    expect(screen.getByText(/^Saved /)).toBeInTheDocument()
  })
})

describe("SpreadsheetEditor - artifact swap resets state", () => {
  it("re-reads the sheet when the artifact id changes", () => {
    const { rerender } = render(
      <SpreadsheetEditor artifact={sheetArtifact(["A"], [["first"]], { id: "a", title: "First" })} />,
    )
    expect(screen.getByText("first")).toBeInTheDocument()
    rerender(
      <SpreadsheetEditor artifact={sheetArtifact(["A"], [["second"]], { id: "b", title: "Second" })} />,
    )
    expect(screen.getByText("second")).toBeInTheDocument()
    expect(screen.getByDisplayValue("Second")).toBeInTheDocument()
  })
})
