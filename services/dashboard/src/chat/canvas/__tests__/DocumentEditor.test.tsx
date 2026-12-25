/**
 * DocumentEditor - Word-style contentEditable rich-text editor coverage.
 *
 * DocumentEditor is a pure React COMPONENT. Its only collaborator seam is the
 * `useArtifactAutosave` hook (sibling `../useArtifactAutosave`), which it calls
 * via `markDirty` / `saveNow` and reads `status` / `lastSavedAt` / `errorMsg`
 * from. We mock that hook so the test owns the save state and can assert the
 * persisted payloads with no network/timer machinery. `SaveBadge` renders for
 * real (it is a pure presentational sibling driven entirely by the hook state).
 *
 * The `Artifact` type comes from `../../CanvasSidePanel` and is type-only, so it
 * erases at compile time - no runtime dependency.
 *
 * Browser surfaces stubbed/driven:
 *   - `document.execCommand` - not implemented in jsdom; spied so the toolbar
 *     formatting buttons (undo/redo/headings/bold/italic/underline/lists) run.
 *   - The contentEditable body's `innerHTML` hydration on mount, and the
 *     `onInput` edit path which reads `editorRef.current.innerHTML`.
 *
 * Branch surface exercised here:
 *   - Hydration effect: artifact.content present → innerHTML set; content null →
 *     innerHTML left untouched; effect keyed on artifact.id (no re-sync on a
 *     content-only change).
 *   - exec(): every toolbar button → document.execCommand(cmd, false, value),
 *     focus(), markDirty({content}); both the no-arg (bold) and value (heading)
 *     formatBlock forms.
 *   - onInput → markDirty({content}) with the live innerHTML.
 *   - onTitleChange: setTitle (input value updates), markDirty({title}),
 *     onArtifactChange?.({title}) present AND absent (optional-chain both legs).
 *   - Save button → saveNow().
 *   - SaveBadge reflecting each mocked status (idle/dirty/saving/saved/error).
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match project convention. Test lives in src/chat/canvas/__tests__/, so
 * DocumentEditor is "../DocumentEditor", the hook seam is "../useArtifactAutosave",
 * and the Artifact type is "../../CanvasSidePanel".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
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

import { DocumentEditor } from "../DocumentEditor"

// ── Fixtures ─────────────────────────────────────────────────────────────────
function makeArtifact(over: Partial<Artifact> = {}): Artifact {
  return {
    id: "art-1",
    conversation_id: "c-1",
    message_id: null,
    project_id: null,
    parent_folder_id: null,
    title: "My Document",
    file_path: null,
    content: "<p>hello world</p>",
    structured_data: null,
    source_file_path: null,
    artifact_type: "document",
    mime_type: null,
    renderer_type: "document",
    file_extension: null,
    export_paths: {},
    is_previewable: true,
    is_editable: true,
    auto_open_preference: "auto",
    is_saved_to_chat: false,
    is_saved_to_project: false,
    autosave_enabled: true,
    last_saved_at: null,
    status: "ready",
    error_message: null,
    version: 1,
    parent_artifact_id: null,
    version_note: null,
    created_by: "u-1",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...over,
  } as Artifact
}

// ── Element accessors ────────────────────────────────────────────────────────

/** The title <input> (placeholder is the only stable hook). */
function titleInput(): HTMLInputElement {
  return screen.getByPlaceholderText("Untitled Document") as HTMLInputElement
}

/** The contentEditable body div. */
function editorBody(): HTMLDivElement {
  const el = document.querySelector('[contenteditable="true"]') as HTMLDivElement | null
  if (!el) throw new Error("no contentEditable body rendered")
  return el
}

/** A toolbar button by its title attribute. */
function toolBtn(title: string): HTMLButtonElement {
  return screen.getByTitle(title) as HTMLButtonElement
}

/** The most recent payload of a given key pushed through markDirty. */
function lastDirty(key: "content" | "title"): unknown {
  for (let i = markDirty.mock.calls.length - 1; i >= 0; i--) {
    const arg = markDirty.mock.calls[i][0]
    if (arg && key in arg) return arg[key]
  }
  throw new Error(`no markDirty payload captured for "${key}"`)
}

let execSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  markDirty.mockReset()
  saveNow.mockReset()
  hookState = { status: "idle", lastSavedAt: null, errorMsg: null }
  // jsdom has no execCommand; install a spy so exec() runs end-to-end.
  execSpy = vi.fn().mockReturnValue(true)
  // @ts-expect-error jsdom Document lacks execCommand in its types.
  document.execCommand = execSpy
})

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  // @ts-expect-error tidy the stub back off the global.
  delete document.execCommand
})

// ── Hydration effect ─────────────────────────────────────────────────────────

describe("DocumentEditor - content hydration", () => {
  it("hydrates the contentEditable body from artifact.content on mount", () => {
    render(<DocumentEditor artifact={makeArtifact({ content: "<h1>Greetings</h1>" })} />)
    expect(editorBody().innerHTML).toBe("<h1>Greetings</h1>")
  })

  it("leaves the body empty when artifact.content is null (no innerHTML write)", () => {
    render(<DocumentEditor artifact={makeArtifact({ content: null })} />)
    // content == null → the `!= null` guard skips the innerHTML assignment.
    expect(editorBody().innerHTML).toBe("")
  })

  it("seeds the title input from artifact.title", () => {
    render(<DocumentEditor artifact={makeArtifact({ title: "Quarterly Report" })} />)
    expect(titleInput().value).toBe("Quarterly Report")
  })

  it("does NOT re-sync the body when only content changes (effect keyed on id)", () => {
    const { rerender } = render(
      <DocumentEditor artifact={makeArtifact({ id: "same", content: "<p>first</p>" })} />,
    )
    expect(editorBody().innerHTML).toBe("<p>first</p>")

    // Simulate a user edit in the body, then a parent re-render with new content
    // but the SAME id → the effect must not blow away the live DOM.
    editorBody().innerHTML = "<p>user typed</p>"
    rerender(
      <DocumentEditor artifact={makeArtifact({ id: "same", content: "<p>second</p>" })} />,
    )
    expect(editorBody().innerHTML).toBe("<p>user typed</p>")
  })

  it("re-hydrates when the artifact id changes", () => {
    const { rerender } = render(
      <DocumentEditor artifact={makeArtifact({ id: "a", content: "<p>doc A</p>" })} />,
    )
    expect(editorBody().innerHTML).toBe("<p>doc A</p>")

    rerender(
      <DocumentEditor artifact={makeArtifact({ id: "b", content: "<p>doc B</p>" })} />,
    )
    expect(editorBody().innerHTML).toBe("<p>doc B</p>")
  })
})

// ── Toolbar formatting buttons (exec path) ───────────────────────────────────

describe("DocumentEditor - toolbar exec commands", () => {
  it("runs document.execCommand, focuses the body, and marks dirty for a simple command", async () => {
    const user = userEvent.setup()
    render(<DocumentEditor artifact={makeArtifact({ content: "<p>body</p>" })} />)

    const body = editorBody()
    const focusSpy = vi.spyOn(body, "focus")
    // Mutate the live body so the captured markDirty payload is observable.
    body.innerHTML = "<b>bolded</b>"

    await user.click(toolBtn("Bold (Ctrl+B)"))

    expect(execSpy).toHaveBeenCalledWith("bold", false, undefined)
    expect(focusSpy).toHaveBeenCalled()
    expect(markDirty).toHaveBeenCalledWith({ content: "<b>bolded</b>" })
  })

  it("passes the formatBlock value argument for heading buttons", async () => {
    const user = userEvent.setup()
    render(<DocumentEditor artifact={makeArtifact()} />)

    await user.click(toolBtn("Heading 1"))
    expect(execSpy).toHaveBeenCalledWith("formatBlock", false, "h1")

    await user.click(toolBtn("Heading 2"))
    expect(execSpy).toHaveBeenCalledWith("formatBlock", false, "h2")

    await user.click(toolBtn("Heading 3"))
    expect(execSpy).toHaveBeenCalledWith("formatBlock", false, "h3")

    await user.click(toolBtn("Paragraph"))
    expect(execSpy).toHaveBeenCalledWith("formatBlock", false, "p")
  })

  it("wires up undo / redo to execCommand", async () => {
    const user = userEvent.setup()
    render(<DocumentEditor artifact={makeArtifact()} />)

    await user.click(toolBtn("Undo (Ctrl+Z)"))
    expect(execSpy).toHaveBeenCalledWith("undo", false, undefined)

    await user.click(toolBtn("Redo (Ctrl+Shift+Z)"))
    expect(execSpy).toHaveBeenCalledWith("redo", false, undefined)
  })

  it("wires up italic / underline to execCommand", async () => {
    const user = userEvent.setup()
    render(<DocumentEditor artifact={makeArtifact()} />)

    await user.click(toolBtn("Italic (Ctrl+I)"))
    expect(execSpy).toHaveBeenCalledWith("italic", false, undefined)

    await user.click(toolBtn("Underline (Ctrl+U)"))
    expect(execSpy).toHaveBeenCalledWith("underline", false, undefined)
  })

  it("wires up the bulleted + numbered list buttons", async () => {
    const user = userEvent.setup()
    render(<DocumentEditor artifact={makeArtifact()} />)

    await user.click(toolBtn("Bulleted list"))
    expect(execSpy).toHaveBeenCalledWith("insertUnorderedList", false, undefined)

    await user.click(toolBtn("Numbered list"))
    expect(execSpy).toHaveBeenCalledWith("insertOrderedList", false, undefined)
  })

  it("marks dirty with the current innerHTML on every exec invocation", async () => {
    const user = userEvent.setup()
    render(<DocumentEditor artifact={makeArtifact({ content: "<p>x</p>" })} />)

    editorBody().innerHTML = "<ul><li>item</li></ul>"
    await user.click(toolBtn("Bulleted list"))

    expect(lastDirty("content")).toBe("<ul><li>item</li></ul>")
  })
})

// ── Body input path ──────────────────────────────────────────────────────────

describe("DocumentEditor - body editing", () => {
  it("marks dirty with the live innerHTML when the body fires input", () => {
    render(<DocumentEditor artifact={makeArtifact({ content: "<p>orig</p>" })} />)

    const body = editorBody()
    body.innerHTML = "<p>edited content</p>"
    fireEvent.input(body)

    expect(markDirty).toHaveBeenCalledWith({ content: "<p>edited content</p>" })
  })
})

// ── Title editing ────────────────────────────────────────────────────────────

describe("DocumentEditor - title editing", () => {
  it("updates the input, marks dirty, and notifies onArtifactChange when provided", async () => {
    const user = userEvent.setup()
    const onArtifactChange = vi.fn()
    render(
      <DocumentEditor
        artifact={makeArtifact({ title: "" })}
        onArtifactChange={onArtifactChange}
      />,
    )

    const input = titleInput()
    await user.type(input, "Z")

    expect(input.value).toBe("Z")
    expect(markDirty).toHaveBeenCalledWith({ title: "Z" })
    expect(onArtifactChange).toHaveBeenCalledWith({ title: "Z" })
  })

  it("does not throw when onArtifactChange is absent (optional-chain both legs)", () => {
    render(<DocumentEditor artifact={makeArtifact({ title: "Start" })} />)

    const input = titleInput()
    // fireEvent.change drives onTitleChange with no onArtifactChange prop.
    fireEvent.change(input, { target: { value: "Renamed" } })

    expect(input.value).toBe("Renamed")
    expect(markDirty).toHaveBeenCalledWith({ title: "Renamed" })
  })

  it("reflects each keystroke as a fresh markDirty title payload", async () => {
    const user = userEvent.setup()
    render(<DocumentEditor artifact={makeArtifact({ title: "" })} />)

    await user.type(titleInput(), "Hi")

    // Last captured title payload is the full controlled value.
    expect(lastDirty("title")).toBe("Hi")
    expect(titleInput().value).toBe("Hi")
  })
})

// ── Manual save button ───────────────────────────────────────────────────────

describe("DocumentEditor - manual save", () => {
  it("invokes saveNow when the Save button is clicked", async () => {
    const user = userEvent.setup()
    render(<DocumentEditor artifact={makeArtifact()} />)

    await user.click(screen.getByRole("button", { name: /Save/ }))
    expect(saveNow).toHaveBeenCalledTimes(1)
  })
})

// ── SaveBadge status reflection (real SaveBadge, mocked hook state) ───────────

describe("DocumentEditor - save badge states", () => {
  it("renders the idle badge by default", () => {
    hookState = { status: "idle", lastSavedAt: null, errorMsg: null }
    render(<DocumentEditor artifact={makeArtifact()} />)
    expect(screen.getByText("Idle")).toBeInTheDocument()
  })

  it("renders the dirty / unsaved badge", () => {
    hookState = { status: "dirty", lastSavedAt: null, errorMsg: null }
    render(<DocumentEditor artifact={makeArtifact()} />)
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument()
  })

  it("renders the saving badge", () => {
    hookState = { status: "saving", lastSavedAt: null, errorMsg: null }
    render(<DocumentEditor artifact={makeArtifact()} />)
    expect(screen.getByText("Saving…")).toBeInTheDocument()
  })

  it("renders the saved badge with a timestamp when lastSavedAt is set", () => {
    hookState = {
      status: "saved",
      lastSavedAt: new Date("2026-01-01T10:30:00Z"),
      errorMsg: null,
    }
    render(<DocumentEditor artifact={makeArtifact()} />)
    expect(screen.getByText(/^Saved /)).toBeInTheDocument()
  })

  it("renders the error badge with the message from the hook", () => {
    hookState = { status: "error", lastSavedAt: null, errorMsg: "network down" }
    render(<DocumentEditor artifact={makeArtifact()} />)
    // The badge surfaces the error string inside the toolbar.
    const toolbar = screen.getByText(/Save failed/).closest("span")!
    expect(within(toolbar).getByText(/network down/)).toBeInTheDocument()
  })
})
