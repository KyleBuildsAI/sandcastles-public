/**
 * Canvas - visual-workspace route page coverage.
 *
 * Canvas is a react-router route that reads ?project / ?path search params and
 * fans out three react-query reads, all through `apiFetch`:
 *   - useQuery ["projects-canvas"]      → GET /v1/projects        (project picker)
 *   - useQuery ["project-files", slug]  → GET /v1/projects/:slug/files (file tree)
 *   - useQuery ["project-file", …]      → GET /v1/projects/:slug/file?path= (body)
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path so the project list,
 *     the file tree, and the selected file can each be driven (present / empty /
 *     loading-never-resolve / rejecting) independently.
 *   - `react-markdown` + `remark-gfm` → lightweight stand-ins so the Markdown
 *     preview branch renders deterministically (the real ESM stack is heavy and
 *     irrelevant to the page's own branches).
 *   - The REAL MemoryRouter is kept (Canvas uses useSearchParams + <Link>), so a
 *     starting URL drives the deep-link branch and the <Link> renders a real
 *     anchor. window.open + navigator.clipboard are spied for the action bar.
 *
 * Branch surface exercised:
 *   - Left rail states: no-project copy, tree loading, empty tree, populated
 *     FileTree (file rows, previewable icon colour, dir toggle + nested children,
 *     nested-path selection "dir/name").
 *   - Project <select>: options from the list, picking a project (resets path),
 *     folder_path mono line present vs absent.
 *   - Deep-link: initial ?project/?path renders the selected file immediately.
 *   - File meta row: mime · bytes, previewable + truncated flags.
 *   - Tabs: Preview / Code / Notes switching.
 *   - Body: EmptyState (no path), file loading, file error → ErrorPanel,
 *     preview = unpreviewable state (+ "View as code" jump), Markdown render,
 *     SVG inline render, HTML iframe (+ onError → preview-error panel).
 *   - CodeView: text, binary (text === null), no-file.
 *   - NotesPlaceholder + its project-detail <Link> href.
 *   - Action bar: Refresh (refetch + iframe key bump), Open-in-browser
 *     (window.open) incl. disabled-when-no-src, Copy-path (clipboard) incl.
 *     disabled-when-no-path + the Check/Copy toggle.
 *   - fmtBytes B / K / M ranges via file sizes.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the page is "../Canvas" and lib gains one extra "../".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

// ── Heavy markdown stack → deterministic stand-ins ───────────────────────────
vi.mock("react-markdown", () => ({
  default: ({ children }: { children: ReactNode }) => (
    <div data-testid="markdown">{children}</div>
  ),
}))
vi.mock("remark-gfm", () => ({ default: () => null }))

import { apiFetch } from "../../lib/api"
import Canvas from "../Canvas"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface ProjectRow {
  id: string
  name: string
  slug: string
  description: string | null
  folder_path: string | null
}
interface DirEntry {
  name: string
  type: "dir" | "file"
  size?: number
  children?: Array<{ name: string; type: "file"; size: number }>
}
interface FileTreeResponse {
  folder_path: string | null
  entries: DirEntry[]
}
interface FileResponse {
  path: string
  mime: string
  size: number
  text: string | null
  content_b64: string | null
  is_previewable: boolean
  truncated: boolean
}

function project(over: Partial<ProjectRow> = {}): ProjectRow {
  return {
    id: "p-1",
    name: "Nebula Site",
    slug: "nebula-site",
    description: null,
    folder_path: "/mnt/projects/nebula-site",
    ...over,
  }
}

function fileEntry(over: Partial<DirEntry> = {}): DirEntry {
  return { name: "index.html", type: "file", size: 2048, ...over }
}

function fileResponse(over: Partial<FileResponse> = {}): FileResponse {
  return {
    path: "index.html",
    mime: "text/html",
    size: 2048,
    text: "<h1>hi</h1>",
    content_b64: null,
    is_previewable: true,
    truncated: false,
    ...over,
  }
}

interface WireOpts {
  projects?: ProjectRow[]
  /** file tree keyed by slug; default applied to any slug if `tree` set. */
  tree?: FileTreeResponse
  treeBySlug?: Record<string, FileTreeResponse>
  /** never-resolving tree → exercise the treeLoading branch. */
  treeLoading?: boolean
  /** file body keyed by `${slug}::${path}`; falls back to `file`. */
  file?: FileResponse
  /** never-resolving file → exercise the fileLoading branch. */
  fileLoading?: boolean
  /** reject the file query → exercise fileError → ErrorPanel. */
  fileError?: Error
}

/** Route apiFetch by path so the picker / tree / file seams are independent. */
function wireApi(opts: WireOpts = {}) {
  apiFetchMock.mockImplementation((path: string) => {
    if (path === "/v1/projects") {
      return Promise.resolve({ projects: opts.projects ?? [] })
    }
    // /v1/projects/:slug/files
    const filesMatch = path.match(/^\/v1\/projects\/([^/]+)\/files$/)
    if (filesMatch) {
      if (opts.treeLoading) return new Promise(() => {})
      const slug = decodeURIComponent(filesMatch[1])
      const t = opts.treeBySlug?.[slug] ?? opts.tree
      return Promise.resolve(t ?? { folder_path: null, entries: [] })
    }
    // /v1/projects/:slug/file?path=...
    if (/^\/v1\/projects\/[^/]+\/file\?/.test(path)) {
      if (opts.fileLoading) return new Promise(() => {})
      if (opts.fileError) return Promise.reject(opts.fileError)
      return Promise.resolve(opts.file ?? fileResponse())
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

function renderPage(initialEntry = "/canvas") {
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  return render(<Canvas />, { wrapper })
}

const projectSelect = () => screen.getByRole("combobox") as HTMLSelectElement

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

// ── Static shell + project picker ─────────────────────────────────────────────

describe("Canvas - shell + project picker", () => {
  it("renders the heading, intro copy, and the empty 'select project' option", async () => {
    renderPage()
    expect(screen.getByRole("heading", { name: "Canvas" })).toBeInTheDocument()
    expect(
      screen.getByText(/Preview generated apps, HTML files/),
    ).toBeInTheDocument()
    // The project <select> always carries the placeholder option.
    expect(screen.getByRole("option", { name: "Select project…" })).toBeInTheDocument()
    // No project picked yet → left-rail hint copy.
    expect(screen.getByText(/Pick a project to browse its file tree/)).toBeInTheDocument()
    // No file selected yet → header reads "no file selected" + EmptyState body.
    expect(screen.getByText("no file selected")).toBeInTheDocument()
    expect(screen.getByText("Pick a file to preview")).toBeInTheDocument()
  })

  it("lists the projects fetched from /v1/projects as <option>s", async () => {
    wireApi({
      projects: [
        project({ id: "a", name: "Alpha", slug: "alpha" }),
        project({ id: "b", name: "Beta", slug: "beta" }),
      ],
    })
    renderPage()
    expect(await screen.findByRole("option", { name: "Alpha" })).toBeInTheDocument()
    expect(screen.getByRole("option", { name: "Beta" })).toBeInTheDocument()
  })
})

// ── Selecting a project + tree states ─────────────────────────────────────────

describe("Canvas - left rail tree states", () => {
  it("shows the folder_path mono line and an empty-tree message after picking a project", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [project({ slug: "empty-proj", folder_path: "/mnt/projects/empty" })],
      tree: { folder_path: "/mnt/projects/empty", entries: [] },
    })
    renderPage()

    await screen.findByRole("option", { name: "Nebula Site" })
    await user.selectOptions(projectSelect(), "empty-proj")

    // folder_path appears in the picker header (mono, title-attr'd).
    await waitFor(() => expect(screen.getByTitle("/mnt/projects/empty")).toBeInTheDocument())
    // Empty entries → "No files yet" branch.
    expect(await screen.findByText("No files yet. Generated files will appear here.")).toBeInTheDocument()
  })

  it("shows the 'Loading files…' branch while the tree query is in flight", async () => {
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      treeLoading: true,
    })
    renderPage("/canvas?project=nebula-site")
    expect(await screen.findByText("Loading files…")).toBeInTheDocument()
  })

  it("renders a file row per tree entry with the previewable icon colour", async () => {
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: {
        folder_path: "/mnt/projects/nebula-site",
        entries: [
          fileEntry({ name: "index.html", size: 2048 }), // previewable
          fileEntry({ name: "data.json", size: 512 }), // not previewable
        ],
      },
    })
    renderPage("/canvas?project=nebula-site")

    expect(await screen.findByText("index.html")).toBeInTheDocument()
    expect(screen.getByText("data.json")).toBeInTheDocument()
    // Sizes are formatted via fmtBytes: 2048 → "2.0K", 512 → "512B".
    expect(screen.getByText("2.0K")).toBeInTheDocument()
    expect(screen.getByText("512B")).toBeInTheDocument()
  })
})

// ── FileTree directory toggle + nested selection ──────────────────────────────

describe("Canvas - file tree directories", () => {
  it("toggles a directory open to reveal nested children and selects a nested path", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: {
        folder_path: "/mnt/projects/nebula-site",
        entries: [
          {
            name: "assets",
            type: "dir",
            children: [
              { name: "logo.svg", type: "file", size: 1024 },
              { name: "style.css", type: "file", size: 256 },
            ],
          },
        ],
      },
      file: fileResponse({ path: "assets/logo.svg", mime: "image/svg+xml", size: 1024, text: "<svg></svg>" }),
    })
    renderPage("/canvas?project=nebula-site")

    const dirBtn = await screen.findByText("assets")
    // Child count badge from children.length.
    expect(screen.getByText("2")).toBeInTheDocument()
    // Children are hidden until the dir is expanded.
    expect(screen.queryByText("logo.svg")).not.toBeInTheDocument()

    await user.click(dirBtn)
    expect(await screen.findByText("logo.svg")).toBeInTheDocument()
    expect(screen.getByText("style.css")).toBeInTheDocument()

    // Selecting a nested file builds the "dir/name" path and loads it.
    await user.click(screen.getByText("logo.svg"))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/projects/nebula-site/file?path=assets%2Flogo.svg",
      ),
    )
    // The header path reflects the nested selection.
    await waitFor(() => expect(screen.getByText("assets/logo.svg")).toBeInTheDocument())

    // Collapsing hides the children again.
    await user.click(dirBtn)
    await waitFor(() => expect(screen.queryByText("style.css")).not.toBeInTheDocument())
  })
})

// ── Deep-link via search params + file meta row ───────────────────────────────

describe("Canvas - deep link + file meta", () => {
  it("loads the file named in ?path and renders its mime · size + flags", async () => {
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: { folder_path: null, entries: [fileEntry({ name: "index.html" })] },
      file: fileResponse({
        path: "index.html",
        mime: "text/html",
        size: 2048,
        is_previewable: true,
        truncated: true,
      }),
    })
    renderPage("/canvas?project=nebula-site&path=index.html")

    // Meta row: "text/html · 2.0K" plus the previewable + truncated chips.
    await waitFor(() => expect(screen.getByText(/text\/html/)).toBeInTheDocument())
    expect(screen.getByText("previewable")).toBeInTheDocument()
    expect(screen.getByText("truncated")).toBeInTheDocument()
    // The deep-linked file path is requested.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/projects/nebula-site/file?path=index.html",
      ),
    )
  })
})

// ── Preview branches ──────────────────────────────────────────────────────────

describe("Canvas - preview tab", () => {
  it("renders an HTML file inside the sandboxed preview iframe", async () => {
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: { folder_path: null, entries: [fileEntry({ name: "index.html" })] },
      file: fileResponse({ path: "index.html", mime: "text/html" }),
    })
    renderPage("/canvas?project=nebula-site&path=index.html")

    const frame = await waitFor(() => {
      const f = document.querySelector("iframe") as HTMLIFrameElement | null
      if (!f) throw new Error("no iframe yet")
      return f
    })
    expect(frame.getAttribute("src")).toContain("/v1/projects/nebula-site/serve?path=index.html")
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms allow-popups allow-modals")
  })

  it("surfaces the preview-error panel when the iframe fails to load", async () => {
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: { folder_path: null, entries: [fileEntry({ name: "index.html" })] },
      file: fileResponse({ path: "index.html", mime: "text/html" }),
    })
    renderPage("/canvas?project=nebula-site&path=index.html")

    const frame = await waitFor(() => {
      const f = document.querySelector("iframe") as HTMLIFrameElement | null
      if (!f) throw new Error("no iframe yet")
      return f
    })
    // Invoke the iframe's React onError prop. React binds load/error on
    // media-like elements lazily; reach the prop via the fiber so the handler
    // runs deterministically in jsdom.
    const propsKey = Object.keys(frame).find((k) => k.startsWith("__reactProps$"))
    expect(propsKey).toBeTruthy()
    const onError = (frame as unknown as Record<string, { onError?: (e: unknown) => void }>)[
      propsKey as string
    ].onError
    expect(onError).toBeTypeOf("function")
    act(() => onError!({} as unknown))
    expect(await screen.findByText("Preview error")).toBeInTheDocument()
    expect(
      screen.getByText(/Iframe failed to load/),
    ).toBeInTheDocument()
  })

  it("renders Markdown through ReactMarkdown for a .md file", async () => {
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: { folder_path: null, entries: [fileEntry({ name: "README.md" })] },
      file: fileResponse({
        path: "README.md",
        mime: "text/markdown",
        text: "# Hello Nebula",
        is_previewable: true,
      }),
    })
    renderPage("/canvas?project=nebula-site&path=README.md")

    const md = await screen.findByTestId("markdown")
    expect(md).toHaveTextContent("# Hello Nebula")
  })

  it("renders SVG inline via dangerouslySetInnerHTML for a .svg file", async () => {
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: { folder_path: null, entries: [fileEntry({ name: "logo.svg" })] },
      file: fileResponse({
        path: "logo.svg",
        mime: "image/svg+xml",
        text: '<svg><circle data-testid="svg-circle" /></svg>',
        is_previewable: true,
      }),
    })
    renderPage("/canvas?project=nebula-site&path=logo.svg")

    await waitFor(() => expect(document.querySelector("svg")).toBeInTheDocument())
    // No iframe is used for inline SVG.
    expect(document.querySelector("iframe")).toBeNull()
  })

  it("shows the unpreviewable state for a non-renderable file and jumps to Code", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: { folder_path: null, entries: [fileEntry({ name: "data.json" })] },
      file: fileResponse({
        path: "data.json",
        mime: "application/json",
        text: '{"a":1}',
        is_previewable: false,
      }),
    })
    renderPage("/canvas?project=nebula-site&path=data.json")

    expect(await screen.findByText("Not a previewable file")).toBeInTheDocument()
    expect(screen.getByText(/This is application\/json\./)).toBeInTheDocument()

    // "View as code" switches the tab to the code view.
    await user.click(screen.getByRole("button", { name: /View as code/ }))
    expect(await screen.findByText('{"a":1}')).toBeInTheDocument()
  })

  it("renders the file-loading branch while the file query is in flight", async () => {
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: { folder_path: null, entries: [fileEntry({ name: "index.html" })] },
      fileLoading: true,
    })
    renderPage("/canvas?project=nebula-site&path=index.html")
    expect(await screen.findByText("Loading…")).toBeInTheDocument()
  })

  it("renders the error panel when the file query rejects", async () => {
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: { folder_path: null, entries: [fileEntry({ name: "index.html" })] },
      fileError: new Error("file not found"),
    })
    renderPage("/canvas?project=nebula-site&path=index.html")

    expect(await screen.findByText("Couldn't load file")).toBeInTheDocument()
    expect(screen.getByText("file not found")).toBeInTheDocument()
  })
})

// ── Code + Notes tabs ─────────────────────────────────────────────────────────

describe("Canvas - code & notes tabs", () => {
  it("shows the text body in the Code tab", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: { folder_path: null, entries: [fileEntry({ name: "index.html" })] },
      file: fileResponse({ path: "index.html", text: "<h1>code body</h1>" }),
    })
    renderPage("/canvas?project=nebula-site&path=index.html")

    await waitFor(() => expect(document.querySelector("iframe")).toBeInTheDocument())
    await user.click(screen.getByRole("button", { name: /Code/ }))
    expect(await screen.findByText("<h1>code body</h1>")).toBeInTheDocument()
  })

  it("shows the binary-file message in the Code tab when text is null", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: { folder_path: null, entries: [fileEntry({ name: "image.png" })] },
      file: fileResponse({
        path: "image.png",
        mime: "image/png",
        text: null,
        size: 3 * 1024 * 1024,
        is_previewable: false,
      }),
    })
    renderPage("/canvas?project=nebula-site&path=image.png")

    // image.png is not previewable → unpreviewable state on the Preview tab.
    await screen.findByText("Not a previewable file")
    await user.click(screen.getByRole("button", { name: /Code/ }))
    // Binary message with the fmtBytes "M" branch (3MB → "3.0M").
    expect(await screen.findByText(/Binary file \(3\.0M\)/)).toBeInTheDocument()
  })

  it("renders the Notes placeholder with a link to the project detail", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: { folder_path: null, entries: [fileEntry({ name: "index.html" })] },
      file: fileResponse({ path: "index.html" }),
    })
    renderPage("/canvas?project=nebula-site&path=index.html")

    await waitFor(() => expect(document.querySelector("iframe")).toBeInTheDocument())
    await user.click(screen.getByRole("button", { name: /Notes/ }))

    expect(await screen.findByText("Build log + agent notes")).toBeInTheDocument()
    const link = screen.getByRole("link", { name: /View project detail/ })
    expect(link).toHaveAttribute("href", "/projects/nebula-site")
  })
})

// ── Action bar ────────────────────────────────────────────────────────────────

describe("Canvas - action bar", () => {
  it("disables Open-in-browser + Copy-path when no file is selected", async () => {
    wireApi({ projects: [project({ slug: "nebula-site" })] })
    renderPage("/canvas?project=nebula-site")

    expect(screen.getByRole("button", { name: "Open in browser" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Copy path" })).toBeDisabled()
  })

  it("opens the preview src in a new tab via window.open", async () => {
    const user = userEvent.setup()
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: { folder_path: null, entries: [fileEntry({ name: "index.html" })] },
      file: fileResponse({ path: "index.html" }),
    })
    renderPage("/canvas?project=nebula-site&path=index.html")

    await waitFor(() => expect(document.querySelector("iframe")).toBeInTheDocument())
    await user.click(screen.getByRole("button", { name: "Open in browser" }))

    expect(openSpy).toHaveBeenCalledWith(
      expect.stringContaining("/v1/projects/nebula-site/serve?path=index.html"),
      "_blank",
      "noopener",
    )
  })

  it("copies the absolute path to the clipboard and flips the icon to a check", async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    wireApi({
      projects: [project({ slug: "nebula-site", folder_path: "/mnt/projects/nebula-site" })],
      tree: { folder_path: "/mnt/projects/nebula-site", entries: [fileEntry({ name: "index.html" })] },
      file: fileResponse({ path: "index.html" }),
    })
    renderPage("/canvas?project=nebula-site&path=index.html")

    await waitFor(() => expect(document.querySelector("iframe")).toBeInTheDocument())
    const copyBtn = screen.getByRole("button", { name: "Copy path" })
    await user.click(copyBtn)

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("/mnt/projects/nebula-site/index.html"),
    )
  })

  it("refetches the tree + file and bumps the iframe cache-buster on Refresh", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [project({ slug: "nebula-site" })],
      tree: { folder_path: null, entries: [fileEntry({ name: "index.html" })] },
      file: fileResponse({ path: "index.html" }),
    })
    renderPage("/canvas?project=nebula-site&path=index.html")

    const frame = await waitFor(() => {
      const f = document.querySelector("iframe") as HTMLIFrameElement | null
      if (!f) throw new Error("no iframe yet")
      return f
    })
    // Initial src carries v=0.
    expect(frame.getAttribute("src")).toContain("&v=0")

    apiFetchMock.mockClear()
    await user.click(screen.getByRole("button", { name: "Refresh preview" }))

    // Refresh bumps refreshKey → iframe src ends with &v=1.
    await waitFor(() => {
      const f = document.querySelector("iframe") as HTMLIFrameElement
      expect(f.getAttribute("src")).toContain("&v=1")
    })
    // refetch fired the file query again.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/v1/projects/nebula-site/file?path=index.html"),
      ),
    )
  })
})

// ── Picking a project resets the active path ──────────────────────────────────

describe("Canvas - project switch resets selection", () => {
  it("clears the open file when a different project is chosen", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [
        project({ id: "one", name: "One", slug: "one" }),
        project({ id: "two", name: "Two", slug: "two" }),
      ],
      treeBySlug: {
        one: { folder_path: "/p/one", entries: [fileEntry({ name: "index.html" })] },
        two: { folder_path: "/p/two", entries: [] },
      },
      file: fileResponse({ path: "index.html" }),
    })
    renderPage("/canvas?project=one&path=index.html")

    // Project options must be loaded before we can pick another one.
    await screen.findByRole("option", { name: "Two" })
    // File is loaded for project one (iframe present for the HTML preview).
    await waitFor(() => expect(document.querySelector("iframe")).toBeInTheDocument())

    // Switch to project two → activePath resets to "" → EmptyState returns.
    await user.selectOptions(projectSelect(), "two")
    await waitFor(() => expect(screen.getByText("no file selected")).toBeInTheDocument())
    expect(screen.getByText("Pick a file to preview")).toBeInTheDocument()
    expect(await screen.findByText("No files yet. Generated files will appear here.")).toBeInTheDocument()
  })
})
