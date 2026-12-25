/**
 * Coverage for SaveToProjectMenu - the "Save to project" dropdown for a canvas
 * Artifact.
 *
 * SaveToProjectMenu is a self-contained COMPONENT with a single data seam:
 *   - `apiFetch` from "../../lib/api" drives BOTH the project list
 *     (useQuery ["projects-list-for-canvas"] → GET /v1/projects) and the persist
 *     action (POST /v1/artifacts/:id/save-to-project).
 *
 * react-query is real (a fresh QueryClient per render, retry disabled), so the
 * project list resolves deterministically. There is no react-router and no
 * global-fetch / file / canvas surface in this module - the only timer is the
 * 4000ms toast auto-dismiss, which we drive with fake timers.
 *
 * The component lives at src/chat/canvas/, so from src/chat/canvas/__tests__/
 * the component is "../SaveToProjectMenu", the Artifact type is
 * "../../CanvasSidePanel", and lib gains one extra "../" → "../../../lib/api".
 *
 * Branches exercised:
 *   - unsaved variant button (FolderPlus + "Save to project"),
 *   - saved variant button (Check + "Saved to project", emerald classes),
 *   - toggle open / close via the trigger button,
 *   - outside mousedown closes the open menu; inside mousedown keeps it open,
 *   - project list response as a bare array,
 *   - project list response as `{ projects: [...] }`,
 *   - empty project list → "No projects yet" copy,
 *   - a project row with no folder_path is disabled (and titled),
 *   - save() success → "Saved to <path>" ok-toast, onSaved fired, menu closes,
 *   - onSaved omitted on success (optional-chaining branch),
 *   - save() busy state (button disabled while in-flight),
 *   - save() error with an Error instance → err.message in the err-toast,
 *   - save() error with a non-Error rejection → String(err) in the err-toast,
 *   - toast auto-dismiss after 4000ms via fake timers.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../../lib/api"
import { SaveToProjectMenu } from "../SaveToProjectMenu"
import type { Artifact } from "../../CanvasSidePanel"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

function makeArtifact(over: Partial<Artifact> = {}): Artifact {
  return {
    id: "art-1",
    conversation_id: "conv-1",
    message_id: null,
    project_id: null,
    parent_folder_id: null,
    title: "My Report",
    file_path: null,
    content: "hello",
    structured_data: null,
    source_file_path: null,
    artifact_type: "document",
    mime_type: "text/markdown",
    renderer_type: "markdown",
    file_extension: "md",
    export_paths: {},
    is_previewable: true,
    is_editable: true,
    auto_open_preference: "auto",
    is_saved_to_chat: false,
    is_saved_to_project: false,
    autosave_enabled: false,
    last_saved_at: null,
    status: "ready",
    error_message: null,
    version: 1,
    parent_artifact_id: null,
    version_note: null,
    created_by: "user",
    created_at: "2026-01-01T00:00:00Z",
    ...over,
  } as Artifact
}

interface ProjectRow {
  id: string
  name: string
  slug: string
  folder_path: string | null
}

function projectRow(over: Partial<ProjectRow> = {}): ProjectRow {
  return {
    id: "p-1",
    name: "Nebula Site",
    slug: "nebula-site",
    folder_path: "/mnt/projects/nebula-site",
    ...over,
  }
}

interface WireOpts {
  /** project-list payload. Pass an array OR a { projects } object OR a rejection. */
  projects?: ProjectRow[] | { projects: ProjectRow[] }
  projectsReject?: Error
  /** save-to-project resolution body. */
  save?: { file_path: string; absolute_path: string }
  /** never-resolving save → exercise the busy branch. */
  saveLoading?: boolean
  /** save rejection (Error or anything). */
  saveReject?: unknown
}

/** Route apiFetch by path so the list seam and the save seam are independent. */
function wireApi(opts: WireOpts = {}) {
  apiFetchMock.mockImplementation((path: string, _options?: RequestInit) => {
    if (path === "/v1/projects") {
      if (opts.projectsReject) return Promise.reject(opts.projectsReject)
      return Promise.resolve(opts.projects ?? [])
    }
    if (/\/save-to-project$/.test(path)) {
      if (opts.saveLoading) return new Promise(() => {})
      if ("saveReject" in opts) return Promise.reject(opts.saveReject)
      return Promise.resolve(
        opts.save ?? { file_path: "canvas/docs/my-report.md", absolute_path: "/abs/canvas/docs/my-report.md" },
      )
    }
    return Promise.resolve(undefined)
  })
}

// ── Harness ──────────────────────────────────────────────────────────────────

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function renderMenu(over: Partial<Parameters<typeof SaveToProjectMenu>[0]> = {}) {
  const props = {
    artifact: makeArtifact(),
    ...over,
  }
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const result = render(<SaveToProjectMenu {...props} />, { wrapper })
  return { ...result, props }
}

/** The trigger button is the first/only top-level button when the menu is closed. */
function trigger() {
  return screen.getByRole("button", { name: /Save to project|Saved to project/ })
}

beforeEach(() => {
  apiFetchMock.mockReset()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// ── Trigger button variants ───────────────────────────────────────────────────

describe("SaveToProjectMenu - trigger button", () => {
  it("renders the unsaved variant (FolderPlus + 'Save to project') by default", () => {
    renderMenu({ artifact: makeArtifact({ is_saved_to_project: false }) })
    const btn = trigger()
    expect(btn).toHaveTextContent("Save to project")
    expect(btn).toHaveAttribute("title", "Save to project folder")
    // Unsaved variant uses the elevated (non-emerald) class set.
    expect(btn.className).toContain("bg-sc-elevated")
    expect(btn.className).not.toContain("emerald")
    // Menu starts closed → no "Pick a project" header.
    expect(screen.queryByText("Pick a project")).not.toBeInTheDocument()
  })

  it("renders the saved variant (Check + 'Saved to project', emerald classes)", () => {
    renderMenu({ artifact: makeArtifact({ is_saved_to_project: true }) })
    const btn = trigger()
    expect(btn).toHaveTextContent("Saved to project")
    expect(btn.className).toContain("emerald")
  })
})

// ── Open / close toggling ──────────────────────────────────────────────────────

describe("SaveToProjectMenu - open/close", () => {
  it("opens the dropdown on click and closes it on a second click", async () => {
    const user = userEvent.setup()
    wireApi({ projects: [projectRow()] })
    renderMenu()

    await user.click(trigger())
    expect(await screen.findByText("Pick a project")).toBeInTheDocument()

    await user.click(trigger())
    await waitFor(() => expect(screen.queryByText("Pick a project")).not.toBeInTheDocument())
  })

  it("closes the open menu on an outside mousedown", async () => {
    const user = userEvent.setup()
    wireApi({ projects: [projectRow()] })
    renderMenu()

    await user.click(trigger())
    expect(await screen.findByText("Pick a project")).toBeInTheDocument()

    // mousedown outside the menu's ref container.
    fireEvent.mouseDown(document.body)
    await waitFor(() => expect(screen.queryByText("Pick a project")).not.toBeInTheDocument())
  })

  it("keeps the menu open on a mousedown inside the menu container", async () => {
    const user = userEvent.setup()
    wireApi({ projects: [projectRow({ name: "Inside Proj" })] })
    renderMenu()

    await user.click(trigger())
    const header = await screen.findByText("Pick a project")

    // mousedown on a node inside the ref → handler's contains() short-circuits.
    fireEvent.mouseDown(header)
    expect(screen.getByText("Pick a project")).toBeInTheDocument()
    expect(screen.getByText("Inside Proj")).toBeInTheDocument()
  })
})

// ── Project list payload shapes ────────────────────────────────────────────────

describe("SaveToProjectMenu - project list shapes", () => {
  it("renders rows when the list comes back as a bare array", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [
        projectRow({ id: "a", name: "Alpha", slug: "alpha" }),
        projectRow({ id: "b", name: "Beta", slug: "beta" }),
      ],
    })
    renderMenu()

    await user.click(trigger())
    expect(await screen.findByText("Alpha")).toBeInTheDocument()
    expect(screen.getByText("Beta")).toBeInTheDocument()
    // The slug is shown in the mono caption.
    expect(screen.getByText("alpha")).toBeInTheDocument()
    expect(screen.getByText("beta")).toBeInTheDocument()
  })

  it("renders rows when the list comes back as { projects: [...] }", async () => {
    const user = userEvent.setup()
    wireApi({ projects: { projects: [projectRow({ name: "Wrapped Proj", slug: "wrapped" })] } })
    renderMenu()

    await user.click(trigger())
    expect(await screen.findByText("Wrapped Proj")).toBeInTheDocument()
    expect(screen.getByText("wrapped")).toBeInTheDocument()
  })

  it("shows the empty-state copy when there are no projects", async () => {
    const user = userEvent.setup()
    wireApi({ projects: [] })
    renderMenu()

    await user.click(trigger())
    expect(
      await screen.findByText("No projects yet. Create one from the Projects page."),
    ).toBeInTheDocument()
  })

  it("disables a project row that has no folder_path", async () => {
    const user = userEvent.setup()
    wireApi({ projects: [projectRow({ name: "No Folder", slug: "no-folder", folder_path: null })] })
    renderMenu()

    await user.click(trigger())
    const row = await screen.findByRole("button", { name: /No Folder/ })
    expect(row).toBeDisabled()
    expect(row).toHaveAttribute("title", "Project has no folder")
  })
})

// ── Save flows ─────────────────────────────────────────────────────────────────

describe("SaveToProjectMenu - save success", () => {
  it("posts to save-to-project, shows the ok toast, fires onSaved, and closes", async () => {
    const user = userEvent.setup()
    const onSaved = vi.fn()
    wireApi({
      projects: [projectRow({ id: "p-9", name: "Target", slug: "target" })],
      save: { file_path: "canvas/docs/target.md", absolute_path: "/abs/target.md" },
    })
    renderMenu({ artifact: makeArtifact({ id: "art-42" }), onSaved })

    await user.click(trigger())
    await user.click(await screen.findByRole("button", { name: /Target/ }))

    // POST went to the artifact-scoped endpoint with the project_id body.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/artifacts/art-42/save-to-project",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ project_id: "p-9" }),
        }),
      ),
    )

    // Success toast names the returned file_path.
    expect(await screen.findByText("Saved to canvas/docs/target.md")).toBeInTheDocument()
    // onSaved fired with (file_path, project_id).
    expect(onSaved).toHaveBeenCalledWith("canvas/docs/target.md", "p-9")
    // Menu closed → "Pick a project" gone.
    await waitFor(() => expect(screen.queryByText("Pick a project")).not.toBeInTheDocument())
  })

  it("does not throw when onSaved is omitted (optional-chaining branch)", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [projectRow({ id: "p-1", name: "Solo", slug: "solo" })],
      save: { file_path: "canvas/docs/solo.md", absolute_path: "/abs/solo.md" },
    })
    renderMenu() // no onSaved prop

    await user.click(trigger())
    await user.click(await screen.findByRole("button", { name: /Solo/ }))

    expect(await screen.findByText("Saved to canvas/docs/solo.md")).toBeInTheDocument()
  })

  it("disables the picked row while the save is in flight (busy branch)", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [projectRow({ id: "p-busy", name: "Busy Proj", slug: "busy" })],
      saveLoading: true,
    })
    renderMenu()

    await user.click(trigger())
    const row = await screen.findByRole("button", { name: /Busy Proj/ })
    await user.click(row)

    // busy === project_id → the same row is disabled while the POST hangs.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Busy Proj/ })).toBeDisabled(),
    )
  })
})

describe("SaveToProjectMenu - save error", () => {
  it("shows the error message + AlertTriangle when save rejects with an Error", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [projectRow({ id: "p-err", name: "Err Proj", slug: "err" })],
      saveReject: new Error("disk full"),
    })
    renderMenu()

    await user.click(trigger())
    await user.click(await screen.findByRole("button", { name: /Err Proj/ }))

    expect(await screen.findByText("disk full")).toBeInTheDocument()
    // The menu stays open after an error (only success closes it).
    expect(screen.getByText("Pick a project")).toBeInTheDocument()
  })

  it("stringifies a non-Error rejection in the error toast", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [projectRow({ id: "p-str", name: "Str Proj", slug: "str" })],
      saveReject: "boom-string",
    })
    renderMenu()

    await user.click(trigger())
    await user.click(await screen.findByRole("button", { name: /Str Proj/ }))

    expect(await screen.findByText("boom-string")).toBeInTheDocument()
  })
})

// ── Toast auto-dismiss (fake timers) ───────────────────────────────────────────

describe("SaveToProjectMenu - toast auto-dismiss", () => {
  it("clears the toast after the 4000ms dismiss callback fires", async () => {
    // Real timers throughout (fake timers deadlock with react-query +
    // userEvent here). Instead, spy on the real setTimeout to capture the
    // 4000ms dismiss callback, then invoke it directly in act() - exercising
    // the `setTimeout(() => setToast(null), 4000)` line deterministically.
    const user = userEvent.setup()
    const dismissCallbacks: Array<() => void> = []
    const realSetTimeout = globalThis.setTimeout
    const setTimeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: (...args: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
        if (delay === 4000) {
          dismissCallbacks.push(() => fn())
          return 0 as unknown as ReturnType<typeof setTimeout>
        }
        return realSetTimeout(fn, delay as number, ...rest)
      }) as typeof setTimeout)

    wireApi({
      projects: [projectRow({ id: "p-t", name: "Toasty", slug: "toasty" })],
      save: { file_path: "canvas/docs/toasty.md", absolute_path: "/abs/toasty.md" },
    })
    renderMenu()

    await user.click(trigger())
    await user.click(await screen.findByRole("button", { name: /Toasty/ }))

    expect(await screen.findByText("Saved to canvas/docs/toasty.md")).toBeInTheDocument()
    // The 4000ms dismiss timer was registered.
    expect(dismissCallbacks).toHaveLength(1)

    // Fire the captured dismiss callback → setToast(null) → toast unmounts.
    act(() => {
      dismissCallbacks.forEach((cb) => cb())
    })
    await waitFor(() =>
      expect(screen.queryByText("Saved to canvas/docs/toasty.md")).not.toBeInTheDocument(),
    )

    setTimeoutSpy.mockRestore()
  })
})
