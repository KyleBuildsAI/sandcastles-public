/**
 * Synthesizer - pending-candidates review page coverage.
 *
 * Synthesizer is a (non-routed) react-query page with a three-panel layout
 * (tab bar | list | detail). It fans out two reads and two mutations, all
 * through `apiFetch`, plus one direct `apiFetch` call for "Reflect":
 *   - useQuery ["synth-workflow-candidates"] → GET /v1/synthesizer/candidates
 *   - useQuery ["synth-project-candidates"]  → GET /v1/synthesizer/project-candidates
 *   - approveMut → POST /v1/synthesizer/{candidates|project-candidates}/<id>/approve
 *   - rejectMut  → POST /v1/synthesizer/{candidates|project-candidates}/<id>/reject
 *   - runReflect → POST /v1/synthesizer/candidates/<id>/reflect (direct apiFetch)
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so each read,
 *     mutation, and the reflect call can be driven (present / empty / loading /
 *     shaped / rejecting) independently.
 *   - A REAL retry-disabled QueryClientProvider backs useQueryClient so the
 *     mutation onSuccess invalidations run against an observable client; tests
 *     spy on client.invalidateQueries to assert them.
 *
 * The page does NOT use react-router or websockets, so no router/ws seams.
 *
 * Branch surface exercised:
 *   - Tabs: workflow/project counts in labels, active-tab styling, switching
 *     clears the current selection.
 *   - List: loading branch per tab, empty-state copy per tab, a card per
 *     candidate. CandidateCard meta (nodes/edges via array, mock passed
 *     true/false/null, gap count 0/1/many → "gap"/"gaps"), status capitalize +
 *     underscore-to-space, selected styling.
 *   - nodeCount/edgeCount helper: array length, JSON-string parse, and the
 *     non-array / unparseable → 0 fallbacks.
 *   - Detail empty placeholder vs a selected card's full panel.
 *   - DetailPanel workflow branch: graph <pre> with node/edge counts.
 *   - DetailPanel project branch: goals (populated + the "none" empty branch),
 *     folder path (set + "(none)"), child-workflow count, memory seed list,
 *     recommended skills list.
 *   - Gap report block when gap_report is a non-empty array.
 *   - Approve mutation: workflow + project URLs, onSuccess invalidations, and
 *     selection cleared (detail returns to the placeholder).
 *   - Reject flow: enter reject mode, type a reason, Confirm reject → POST with
 *     the reason body + invalidations; Cancel resets the mode.
 *   - Reflect: opens the panel, POSTs reflect with {kind}, renders the critique;
 *     the error path renders "Reflect failed: ...".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the page is "../Synthesizer" and lib gains one extra "../".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../lib/api"
import Synthesizer from "../Synthesizer"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface WorkflowCandidate {
  id: string
  source_prompt: string
  summary: string
  proposed_name: string
  proposed_slug: string
  proposed_description: string | null
  nodes: unknown
  edges: unknown
  estimated_cost_min_usd: string | null
  estimated_cost_max_usd: string | null
  estimated_duration_seconds: number | null
  gap_report: unknown
  mock_execution_passed: boolean | null
  status: string
  created_at: string
}

interface ProjectCandidate {
  id: string
  source_prompt: string
  summary: string
  proposed_name: string
  proposed_slug: string
  proposed_description: string | null
  proposed_goals: unknown
  proposed_folder_path: string | null
  memory_seed: unknown
  child_workflow_candidate_ids: string[]
  recommended_skill_slugs: string[]
  estimated_cost_min_usd: string | null
  estimated_cost_max_usd: string | null
  estimated_duration_seconds: number | null
  gap_report: unknown
  status: string
  created_at: string
}

function wfCandidate(over: Partial<WorkflowCandidate> = {}): WorkflowCandidate {
  return {
    id: "wf-1",
    source_prompt: "Build a nightly resilver health check workflow",
    summary: "Checks the array nightly and pings on anomalies",
    proposed_name: "Resilver Watch",
    proposed_slug: "resilver-watch",
    proposed_description: "nightly health workflow",
    nodes: [{ id: "n1" }, { id: "n2" }, { id: "n3" }],
    edges: [{ from: "n1", to: "n2" }, { from: "n2", to: "n3" }],
    estimated_cost_min_usd: "0.01",
    estimated_cost_max_usd: "0.05",
    estimated_duration_seconds: 120,
    gap_report: [],
    mock_execution_passed: true,
    status: "pending_review",
    created_at: "2026-05-01T00:00:00.000Z",
    ...over,
  }
}

function pjCandidate(over: Partial<ProjectCandidate> = {}): ProjectCandidate {
  return {
    id: "pj-1",
    source_prompt: "Scaffold a media-ingest pipeline project",
    summary: "Sets up Radarr/Sonarr ingest with sorting",
    proposed_name: "Media Ingest",
    proposed_slug: "media-ingest",
    proposed_description: "ingest pipeline",
    proposed_goals: ["Ingest movies", "Ingest TV", "Auto-sort downloads"],
    proposed_folder_path: "/mnt/data/ingest",
    memory_seed: [{ subject: "ingest", predicate: "uses", object: "Radarr" }],
    child_workflow_candidate_ids: ["wf-a", "wf-b"],
    recommended_skill_slugs: ["file-sort", "metadata-fetch"],
    estimated_cost_min_usd: "0.10",
    estimated_cost_max_usd: "0.40",
    estimated_duration_seconds: 600,
    gap_report: [],
    status: "pending_review",
    created_at: "2026-05-01T00:00:00.000Z",
    ...over,
  }
}

interface WireOpts {
  workflows?: WorkflowCandidate[]
  projects?: ProjectCandidate[]
  /** Leave a query pending forever to exercise the loading branch. */
  workflowsPending?: boolean
  projectsPending?: boolean
  /** Override the approve POST result. */
  approve?: () => Promise<unknown>
  /** Override the reject POST result. */
  reject?: () => Promise<unknown>
  /** Override the reflect POST result. */
  reflect?: () => Promise<unknown>
}

const NEVER = new Promise<never>(() => {})

/** Route apiFetch by path (and POST sub-path) so each seam is independent. */
function wireApi(opts: WireOpts = {}) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method
    if (/\/reflect$/.test(path) && method === "POST") {
      return (opts.reflect ?? (() => Promise.resolve({ critique: "Looks solid." })))()
    }
    if (/\/approve$/.test(path) && method === "POST") {
      return (opts.approve ?? (() => Promise.resolve({ ok: true })))()
    }
    if (/\/reject$/.test(path) && method === "POST") {
      return (opts.reject ?? (() => Promise.resolve({ ok: true })))()
    }
    if (path === "/v1/synthesizer/candidates") {
      if (opts.workflowsPending) return NEVER
      return Promise.resolve({ candidates: opts.workflows ?? [] })
    }
    if (path === "/v1/synthesizer/project-candidates") {
      if (opts.projectsPending) return NEVER
      return Promise.resolve({ candidates: opts.projects ?? [] })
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

function renderPage() {
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const utils = render(<Synthesizer />, { wrapper })
  return { client, ...utils }
}

const workflowTab = () => screen.getByRole("button", { name: /Workflow drafts/ })
const projectTab = () => screen.getByRole("button", { name: /Project drafts/ })

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Static shell + tabs ──────────────────────────────────────────────────────

describe("Synthesizer - shell + tabs", () => {
  it("renders the heading, intro copy, and both draft tabs", () => {
    renderPage()
    expect(screen.getByRole("heading", { name: "Synthesizer" })).toBeInTheDocument()
    expect(
      screen.getByText(/Review, then approve to materialize/),
    ).toBeInTheDocument()
    expect(workflowTab()).toBeInTheDocument()
    expect(projectTab()).toBeInTheDocument()
  })

  it("shows live counts in the tab labels and the workflows tab is active by default", async () => {
    wireApi({
      workflows: [wfCandidate({ id: "a" }), wfCandidate({ id: "b" })],
      projects: [pjCandidate({ id: "c" })],
    })
    renderPage()

    await waitFor(() => expect(workflowTab().textContent).toContain("(2)"))
    expect(projectTab().textContent).toContain("(1)")
    // Active workflows tab carries the highlighted border colour.
    expect(workflowTab().className).toContain("border-purple-500")
    expect(projectTab().className).toContain("border-transparent")
  })

  it("shows the placeholder in the detail pane before any card is selected", () => {
    renderPage()
    expect(
      screen.getByText(/Pick a draft on the left to see what the synthesizer proposed/),
    ).toBeInTheDocument()
  })
})

// ── Loading branch ───────────────────────────────────────────────────────────

describe("Synthesizer - loading state", () => {
  it("shows the loading row for the workflows tab while its query is pending", () => {
    wireApi({ workflowsPending: true })
    renderPage()
    expect(screen.getByText("Loading…")).toBeInTheDocument()
    // No empty-state copy while loading.
    expect(screen.queryByText(/No workflow drafts pending/)).not.toBeInTheDocument()
  })

  it("shows the loading row for the projects tab while its query is pending", async () => {
    const user = userEvent.setup()
    wireApi({ projectsPending: true })
    renderPage()

    await user.click(projectTab())
    expect(screen.getByText("Loading…")).toBeInTheDocument()
    expect(screen.queryByText(/No project drafts pending/)).not.toBeInTheDocument()
  })
})

// ── Empty states ─────────────────────────────────────────────────────────────

describe("Synthesizer - empty states", () => {
  it("renders the workflow empty-state copy when there are no workflow drafts", async () => {
    wireApi({ workflows: [] })
    renderPage()
    expect(
      await screen.findByText(/No workflow drafts pending\. Ask the synthesizer agent to create one\./),
    ).toBeInTheDocument()
  })

  it("renders the project empty-state copy after switching to the projects tab", async () => {
    const user = userEvent.setup()
    wireApi({ projects: [] })
    renderPage()

    await user.click(projectTab())
    expect(
      await screen.findByText(/No project drafts pending\. Ask the synthesizer agent to scaffold a project\./),
    ).toBeInTheDocument()
  })
})

// ── Candidate cards (list) ───────────────────────────────────────────────────

describe("Synthesizer - workflow candidate cards", () => {
  it("renders a card with name, summary, node/edge meta, mock-passed badge, and formatted status", async () => {
    wireApi({
      workflows: [
        wfCandidate({
          id: "wf-x",
          proposed_name: "Backup Orchestrator",
          summary: "Runs the nightly backup fan-out",
          nodes: [{ id: "1" }, { id: "2" }],
          edges: [{ a: 1 }],
          mock_execution_passed: true,
          gap_report: [],
          status: "pending_review",
        }),
      ],
    })
    renderPage()

    await screen.findByText("Backup Orchestrator")
    expect(screen.getByText("Runs the nightly backup fan-out")).toBeInTheDocument()
    // meta string: "2 nodes · 1 edges".
    expect(screen.getByText("2 nodes · 1 edges")).toBeInTheDocument()
    expect(screen.getByText("mock passed")).toBeInTheDocument()
    // status underscores → spaces, capitalize class applied.
    expect(screen.getByText("pending review")).toBeInTheDocument()
  })

  it("shows the mock-failed badge and a singular gap label, and counts JSON-string nodes/edges", async () => {
    wireApi({
      workflows: [
        wfCandidate({
          id: "wf-fail",
          // nodes/edges as JSON strings → nodeCount parses them.
          nodes: JSON.stringify([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }]),
          edges: JSON.stringify([{ e: 1 }, { e: 2 }]),
          mock_execution_passed: false,
          gap_report: ["missing credential"],
        }),
      ],
    })
    renderPage()

    await screen.findByText("Resilver Watch")
    expect(screen.getByText("4 nodes · 2 edges")).toBeInTheDocument()
    expect(screen.getByText("mock failed")).toBeInTheDocument()
    // Singular "gap" for exactly one gap.
    expect(screen.getByText("1 gap")).toBeInTheDocument()
  })

  it("hides both mock badges when mock_execution_passed is null and pluralises multiple gaps; unparseable nodes count as 0", async () => {
    wireApi({
      workflows: [
        wfCandidate({
          id: "wf-null",
          mock_execution_passed: null,
          // not an array and not valid JSON → nodeCount → 0; number is also 0.
          nodes: "not-json",
          edges: 42,
          gap_report: ["g1", "g2", "g3"],
        }),
      ],
    })
    renderPage()

    await screen.findByText("Resilver Watch")
    expect(screen.queryByText("mock passed")).not.toBeInTheDocument()
    expect(screen.queryByText("mock failed")).not.toBeInTheDocument()
    expect(screen.getByText("0 nodes · 0 edges")).toBeInTheDocument()
    // Plural "gaps" for >1.
    expect(screen.getByText("3 gaps")).toBeInTheDocument()
  })
})

describe("Synthesizer - project candidate cards", () => {
  it("renders project cards with goals/workflows meta after switching tabs", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [
        pjCandidate({
          id: "pj-x",
          proposed_name: "Photo Archive",
          summary: "Imports and dedupes the photo library",
          proposed_goals: ["Import", "Dedupe"],
          child_workflow_candidate_ids: ["w1", "w2", "w3"],
          gap_report: [],
        }),
      ],
    })
    renderPage()

    await user.click(projectTab())
    await screen.findByText("Photo Archive")
    expect(screen.getByText("Imports and dedupes the photo library")).toBeInTheDocument()
    // meta string: "2 goals · 3 workflows".
    expect(screen.getByText("2 goals · 3 workflows")).toBeInTheDocument()
  })
})

// ── Tab switching clears the selection ────────────────────────────────────────

describe("Synthesizer - tab switching", () => {
  it("clears the current selection when switching tabs", async () => {
    const user = userEvent.setup()
    wireApi({
      workflows: [wfCandidate({ id: "wf-sel", proposed_name: "Selectable WF" })],
      projects: [pjCandidate({ id: "pj-sel", proposed_name: "Selectable PJ" })],
    })
    renderPage()

    // Select a workflow card → detail panel shows its source prompt.
    await user.click(await screen.findByText("Selectable WF"))
    expect(await screen.findByText("Source prompt")).toBeInTheDocument()

    // Switch to projects → selection cleared → placeholder back.
    await user.click(projectTab())
    expect(
      await screen.findByText(/Pick a draft on the left/),
    ).toBeInTheDocument()
    expect(screen.queryByText("Source prompt")).not.toBeInTheDocument()
  })
})

// ── Detail panel: workflow ────────────────────────────────────────────────────

describe("Synthesizer - workflow detail panel", () => {
  it("shows the source prompt, summary, name/slug, the graph block, and selects the card", async () => {
    const user = userEvent.setup()
    wireApi({
      workflows: [
        wfCandidate({
          id: "wf-detail",
          proposed_name: "Detail WF",
          proposed_slug: "detail-wf",
          source_prompt: "Make a detailed graph workflow",
          summary: "graph summary",
          nodes: [{ id: "n1" }, { id: "n2" }],
          edges: [{ from: "n1", to: "n2" }],
          gap_report: [],
        }),
      ],
    })
    renderPage()

    const card = (await screen.findByText("Detail WF")).closest("button") as HTMLElement
    await user.click(card)
    // Card now styled as selected.
    await waitFor(() => expect(card.className).toContain("border-purple-500/60"))

    expect(screen.getByText("Make a detailed graph workflow")).toBeInTheDocument()
    // "graph summary" appears both as the card subtitle and in the detail panel.
    expect(screen.getAllByText("graph summary").length).toBeGreaterThanOrEqual(1)
    // Name + slug detail fields.
    expect(screen.getByText("detail-wf")).toBeInTheDocument()
    // Graph header carries the node/edge counts.
    expect(screen.getByText("Graph (2 nodes, 1 edges)")).toBeInTheDocument()
    // The graph <pre> serialises nodes + edges.
    const pre = document.querySelector("pre") as HTMLElement
    expect(pre.textContent).toContain('"nodes"')
    expect(pre.textContent).toContain('"edges"')
  })

  it("renders the gap report block when gaps are present", async () => {
    const user = userEvent.setup()
    wireApi({
      workflows: [
        wfCandidate({ id: "wf-gap", proposed_name: "Gappy WF", gap_report: ["needs an API key", "missing node config"] }),
      ],
    })
    renderPage()

    await user.click(await screen.findByText("Gappy WF"))
    expect(await screen.findByText("Gaps (2)")).toBeInTheDocument()
    const gapPre = screen.getByText(/needs an API key/)
    expect(gapPre.textContent).toContain("missing node config")
  })
})

// ── Detail panel: project ─────────────────────────────────────────────────────

describe("Synthesizer - project detail panel", () => {
  it("renders goals, folder path, child-workflow count, memory seed, and recommended skills", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [
        pjCandidate({
          id: "pj-detail",
          proposed_name: "Detail PJ",
          proposed_goals: ["Goal one", "Goal two"],
          proposed_folder_path: "/mnt/data/project",
          child_workflow_candidate_ids: ["a", "b", "c"],
          memory_seed: [
            { subject: "project", predicate: "targets", object: "media" },
            { subject: "project", predicate: "uses", object: "Sonarr" },
          ],
          recommended_skill_slugs: ["skill-a", "skill-b"],
        }),
      ],
    })
    renderPage()

    await user.click(projectTab())
    await user.click(await screen.findByText("Detail PJ"))

    expect(await screen.findByText("Goals")).toBeInTheDocument()
    expect(screen.getByText("Goal one")).toBeInTheDocument()
    expect(screen.getByText("Goal two")).toBeInTheDocument()
    // Folder path + child count.
    expect(screen.getByText("/mnt/data/project")).toBeInTheDocument()
    expect(screen.getByText("Child workflows")).toBeInTheDocument()
    // Memory seed block (subject/predicate/object rows). The predicate sits in
    // its own <span>; the object text is broken across nodes in the same <li>.
    expect(screen.getByText("Memory seed (2)")).toBeInTheDocument()
    expect(screen.getByText("targets")).toBeInTheDocument()
    expect(screen.getByText("uses")).toBeInTheDocument()
    // The object value "Sonarr" lives in the second seed <li> alongside its span.
    const usesLi = screen.getByText("uses").closest("li") as HTMLElement
    expect(usesLi.textContent).toContain("Sonarr")
    // Recommended skills.
    expect(screen.getByText("Recommended skills")).toBeInTheDocument()
    expect(screen.getByText("skill-a, skill-b")).toBeInTheDocument()
  })

  it("renders the 'none' goal fallback, '(none)' folder, and hides memory/skills when empty", async () => {
    const user = userEvent.setup()
    wireApi({
      projects: [
        pjCandidate({
          id: "pj-empty",
          proposed_name: "Empty PJ",
          proposed_goals: [],
          proposed_folder_path: null,
          memory_seed: [],
          recommended_skill_slugs: [],
        }),
      ],
    })
    renderPage()

    await user.click(projectTab())
    await user.click(await screen.findByText("Empty PJ"))

    // Empty goals → the "none" list item.
    expect(await screen.findByText("none")).toBeInTheDocument()
    // Null folder path → "(none)".
    expect(screen.getByText("(none)")).toBeInTheDocument()
    // No memory-seed or recommended-skills blocks when both empty.
    expect(screen.queryByText(/Memory seed/)).not.toBeInTheDocument()
    expect(screen.queryByText("Recommended skills")).not.toBeInTheDocument()
  })
})

// ── Approve mutation ──────────────────────────────────────────────────────────

describe("Synthesizer - approve", () => {
  it("approves a workflow draft via the workflow URL, invalidates the caches, and clears the selection", async () => {
    const user = userEvent.setup()
    const approve = vi.fn().mockResolvedValue({ ok: true })
    wireApi({ workflows: [wfCandidate({ id: "wf-app", proposed_name: "Approve WF" })], approve })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await user.click(await screen.findByText("Approve WF"))
    await user.click(await screen.findByRole("button", { name: "Approve" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/synthesizer/candidates/wf-app/approve", { method: "POST" }),
    )
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["synth-workflow-candidates"] }),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["synth-project-candidates"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["workflows"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["projects"] })
    // Selection cleared → detail returns to the placeholder.
    await waitFor(() =>
      expect(screen.getByText(/Pick a draft on the left/)).toBeInTheDocument(),
    )
  })

  it("approves a project draft via the project-candidates URL", async () => {
    const user = userEvent.setup()
    const approve = vi.fn().mockResolvedValue({ ok: true })
    wireApi({ projects: [pjCandidate({ id: "pj-app", proposed_name: "Approve PJ" })], approve })
    renderPage()

    await user.click(projectTab())
    await user.click(await screen.findByText("Approve PJ"))
    await user.click(await screen.findByRole("button", { name: "Approve" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/synthesizer/project-candidates/pj-app/approve",
        { method: "POST" },
      ),
    )
  })
})

// ── Reject flow ───────────────────────────────────────────────────────────────

describe("Synthesizer - reject", () => {
  it("opens the reject form, submits the reason, and invalidates the candidate caches", async () => {
    const user = userEvent.setup()
    const reject = vi.fn().mockResolvedValue({ ok: true })
    wireApi({ workflows: [wfCandidate({ id: "wf-rej", proposed_name: "Reject WF" })], reject })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await user.click(await screen.findByText("Reject WF"))
    // Enter reject mode.
    await user.click(await screen.findByRole("button", { name: "Reject" }))

    const textarea = screen.getByPlaceholderText(/Why are you rejecting this/)
    await user.type(textarea, "duplicate of an existing workflow")
    await user.click(screen.getByRole("button", { name: "Confirm reject" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/synthesizer/candidates/wf-rej/reject", {
        method: "POST",
        body: JSON.stringify({ reason: "duplicate of an existing workflow" }),
      }),
    )
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["synth-workflow-candidates"] }),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["synth-project-candidates"] })
  })

  it("cancels out of the reject form without submitting", async () => {
    const user = userEvent.setup()
    const reject = vi.fn().mockResolvedValue({ ok: true })
    wireApi({ workflows: [wfCandidate({ id: "wf-cancel", proposed_name: "Cancel WF" })], reject })
    renderPage()

    await user.click(await screen.findByText("Cancel WF"))
    await user.click(await screen.findByRole("button", { name: "Reject" }))

    const textarea = screen.getByPlaceholderText(/Why are you rejecting this/)
    await user.type(textarea, "changed my mind")
    await user.click(screen.getByRole("button", { name: "Cancel" }))

    // Form is gone; the inline Reject button is back.
    await waitFor(() =>
      expect(screen.queryByPlaceholderText(/Why are you rejecting this/)).not.toBeInTheDocument(),
    )
    expect(screen.getByRole("button", { name: "Reject" })).toBeInTheDocument()
    expect(apiFetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining("/reject"),
      expect.anything(),
    )
  })
})

// ── Reflect ───────────────────────────────────────────────────────────────────

describe("Synthesizer - reflect", () => {
  it("runs reflect via a direct POST and renders the returned critique", async () => {
    const user = userEvent.setup()
    const reflect = vi.fn().mockResolvedValue({ critique: "Consider adding a retry node." })
    wireApi({ workflows: [wfCandidate({ id: "wf-ref", proposed_name: "Reflect WF" })], reflect })
    renderPage()

    await user.click(await screen.findByText("Reflect WF"))
    // The dedicated Reflect action button (the one with a title attr).
    const reflectBtn = screen
      .getAllByRole("button", { name: /Reflect/ })
      .find((b) => b.getAttribute("title")?.includes("critique")) as HTMLElement
    await user.click(reflectBtn)

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/synthesizer/candidates/wf-ref/reflect", {
        method: "POST",
        body: JSON.stringify({ kind: "workflow" }),
      }),
    )
    expect(await screen.findByText("Consider adding a retry node.")).toBeInTheDocument()
  })

  it("surfaces a 'Reflect failed' message when the reflect call rejects", async () => {
    const user = userEvent.setup()
    const reflect = vi.fn().mockRejectedValue(new Error("model timeout"))
    wireApi({ workflows: [wfCandidate({ id: "wf-ref-err", proposed_name: "Reflect Err WF" })], reflect })
    renderPage()

    await user.click(await screen.findByText("Reflect Err WF"))
    const reflectBtn = screen
      .getAllByRole("button", { name: /Reflect/ })
      .find((b) => b.getAttribute("title")?.includes("critique")) as HTMLElement
    await user.click(reflectBtn)

    expect(await screen.findByText("Reflect failed: model timeout")).toBeInTheDocument()
  })
})
