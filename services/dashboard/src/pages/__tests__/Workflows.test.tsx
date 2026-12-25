/**
 * Workflows - visual workflow builder page coverage.
 *
 * Workflows is a NON-routed react-query page. It owns view state via local
 * useState: a list view ("workflows" tab) <-> a runs table ("runs" tab) <->
 * the full ReactFlow editor (entered via editId). It fans reads + mutations
 * through `apiFetch`:
 *   - list      useQuery ["workflows"]                → GET /v1/workflows
 *   - detail    useQuery ["workflow-detail", id]      → GET /v1/workflows/:id
 *   - create    POST /v1/workflows
 *   - delete    DELETE /v1/workflows/:id
 *   - rename    PUT  /v1/workflows/:id   { name }
 *   - save      PUT  /v1/workflows/:id   { nodes, edges }
 *   - execute   POST /v1/workflows/:id/execute        (card Run + editor Run)
 *   - run poll  GET  /v1/workflows/runs/:runId
 *   - run inst  GET  /v1/workflows/runs/:runId/instances     (group fan-out)
 *   - run ckpt  GET  /v1/workflows/runs/:runId/checkpoints
 *   - generate  POST /v1/workflows/generate           (AI dialog)
 *   - palette   GET  /v1/assistants /agents /tools /mcp /skills /models
 *   - cross runs GET /v1/workflows/runs?...            (Runs tab)
 *
 * Heavy children mocked:
 *   - "@xyflow/react" - the canvas. Stubbed ReactFlow renders children +
 *     exposes the node/edge counts and a clickable hook per node so we can
 *     drive onNodeClick (→ inspector) without a real flow layout. Hooks
 *     (useNodesState/useEdgesState) are reimplemented with React state so the
 *     editor's setNodes/setEdges plumbing runs for real.
 *   - "../components/workflow/WorkflowNode" - supplies a trivial nodeTypes so
 *     the page import resolves without pulling the real card renderer.
 *
 * Used for real (pure, no I/O): node-specs (specFor / missingRequired /
 * fieldsBySection), validation (validateGraph), Field, model-selection,
 * the undo-stack + run-instance/checkpoint hooks (they just call apiFetch).
 *
 * From src/pages/__tests__/ the page is "../Workflows"; lib gains one "../".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import React from "react"

// ── @xyflow/react seam ───────────────────────────────────────────────────────
// The real canvas needs layout/measurement we can't do in jsdom. The stub
// renders the children (Background/Controls/MiniMap) and a small per-node
// proxy so onNodeClick / onNodeContextMenu can be fired from a test.
vi.mock("@xyflow/react", async () => {
  const ReactMod = await import("react")
  const r = ReactMod.default

  const ReactFlow = (props: Record<string, unknown>) => {
    const nodes = (props.nodes as Array<{ id: string; type?: string; data?: Record<string, unknown> }>) ?? []
    const edges = (props.edges as Array<{ id: string }>) ?? []
    const onNodeClick = props.onNodeClick as ((e: unknown, n: unknown) => void) | undefined
    const onNodeContextMenu = props.onNodeContextMenu as ((e: unknown, n: unknown) => void) | undefined
    return r.createElement(
      "div",
      { "data-testid": "rf-canvas", "data-node-count": nodes.length, "data-edge-count": edges.length },
      r.createElement("div", { "data-testid": "rf-children" }, props.children as ReactNode),
      nodes.map((n) =>
        r.createElement(
          "button",
          {
            key: n.id,
            "data-testid": `rf-node-${n.id}`,
            "data-node-type": n.type ?? "",
            onClick: () => onNodeClick?.({}, n),
            onContextMenu: (e: { preventDefault: () => void; clientX: number; clientY: number }) => {
              e.preventDefault?.()
              onNodeContextMenu?.(
                { preventDefault: () => {}, clientX: 10, clientY: 10 },
                n,
              )
            },
          },
          `node:${n.id}`,
        ),
      ),
    )
  }
  const passthrough = (testid: string) => (props: { children?: ReactNode }) =>
    r.createElement("div", { "data-testid": testid }, props.children)

  const ConnectionMode = { Loose: "loose", Strict: "strict" }
  const Position = { Top: "top", Bottom: "bottom", Left: "left", Right: "right" }

  // useNodesState / useEdgesState: real React state so setNodes/setEdges work.
  const useNodesState = (initial: unknown[]) => {
    const [nodes, setNodes] = r.useState(initial)
    const onNodesChange = r.useCallback(() => {}, [])
    return [nodes, setNodes, onNodesChange]
  }
  const useEdgesState = (initial: unknown[]) => {
    const [edges, setEdges] = r.useState(initial)
    const onEdgesChange = r.useCallback(() => {}, [])
    return [edges, setEdges, onEdgesChange]
  }
  const addEdge = (params: Record<string, unknown>, eds: unknown[]) => [
    ...eds,
    { id: `e-${(params.source as string) ?? "s"}-${(params.target as string) ?? "t"}`, ...params },
  ]
  const reconnectEdge = (_old: unknown, _conn: unknown, eds: unknown[]) => eds
  const useReactFlow = () => ({
    fitView: () => {},
    getNodes: () => [],
    getEdges: () => [],
    project: (p: unknown) => p,
    screenToFlowPosition: (p: unknown) => p,
  })

  return {
    ReactFlow,
    default: ReactFlow,
    Background: passthrough("rf-background"),
    Controls: passthrough("rf-controls"),
    MiniMap: passthrough("rf-minimap"),
    Handle: passthrough("rf-handle"),
    ReactFlowProvider: passthrough("rf-provider"),
    ConnectionMode,
    Position,
    useNodesState,
    useEdgesState,
    useReactFlow,
    addEdge,
    reconnectEdge,
  }
})
vi.mock("@xyflow/react/dist/style.css", () => ({}))

// WorkflowNode: trivial nodeTypes so the page import resolves cheaply.
vi.mock("../../components/workflow/WorkflowNode", () => ({
  nodeTypes: {},
  NODE_PORT_CONFIG: {},
}))

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({ apiFetch: vi.fn() }))

import { apiFetch } from "../../lib/api"
import Workflows from "../Workflows"

const apiFetchMock = apiFetch as unknown as Mock

// ── Types + fixtures ─────────────────────────────────────────────────────────

interface Wf {
  id: string
  name: string
  slug: string
  description: string | null
  nodes: Array<Record<string, unknown>>
  edges: Array<Record<string, unknown>>
  enabled: boolean
  node_count?: number
  edge_count?: number
  created_at: string
  updated_at: string
}

function wf(over: Partial<Wf> = {}): Wf {
  return {
    id: "wf-1",
    name: "My Workflow",
    slug: "my-workflow",
    description: "A test workflow",
    nodes: [],
    edges: [],
    enabled: true,
    node_count: 2,
    edge_count: 1,
    created_at: "2026-05-01T00:00:00.000Z",
    updated_at: "2026-05-02T00:00:00.000Z",
    ...over,
  }
}

// A small valid-ish graph: trigger → tool → output. The trigger spec has
// no required fields by default; the output node WILL produce validation
// errors (no output_kind) which exercises the validation surface.
const triggerNode = { id: "trigger-1", type: "trigger", position: { x: 0, y: 0 }, data: { label: "Start" } }
const toolNode = { id: "tool-1", type: "tool", position: { x: 200, y: 0 }, data: { label: "Tool", entitySlug: "echo" } }
const groupNode = { id: "group-1", type: "group", position: { x: 0, y: 300 }, data: { label: "Group", concurrency: 1, inputArrayPath: null }, style: { width: 320, height: 200 } }
const edge1 = { id: "e-1", source: "trigger-1", target: "tool-1" }

interface RunRow {
  id: string
  status: "running" | "succeeded" | "failed" | "cancelled"
  output: unknown
  error_message: string | null
  duration_ms: number | null
}
interface NodeRunRow {
  id: string
  node_id: string
  node_type: string
  node_subtype: string | null
  status: "pending" | "running" | "succeeded" | "failed" | "skipped"
  output_payload: unknown
  error_message: string | null
  duration_ms: number | null
}

interface CrossRunRow {
  id: string
  workflow_id: string
  workflow_name: string
  workflow_slug: string
  status: string
  triggered_by: string
  started_at: string
  completed_at: string | null
  duration_ms: number | null
  cost_usd: string | null
  error_message: string | null
}

function crossRun(over: Partial<CrossRunRow> = {}): CrossRunRow {
  return {
    id: "run-abcdef12-0000",
    workflow_id: "wf-1",
    workflow_name: "My Workflow",
    workflow_slug: "my-workflow",
    status: "succeeded",
    triggered_by: "manual",
    started_at: new Date(Date.now() - 5000).toISOString(),
    completed_at: new Date().toISOString(),
    duration_ms: 1500,
    cost_usd: "0.01",
    error_message: null,
    ...over,
  }
}

const NEVER = new Promise<never>(() => {})

interface WireOpts {
  workflows?: Wf[]
  details?: Record<string, Wf>
  /** detail by id when entering the editor */
  execute?: () => Promise<unknown>
  generate?: () => Promise<unknown>
  create?: () => Promise<unknown>
  del?: () => Promise<unknown>
  put?: () => Promise<unknown>
  /** run poll by runId */
  runs?: Record<string, { run: RunRow; nodes: NodeRunRow[] }>
  /** cross-workflow runs (Runs tab) */
  crossRuns?: { runs: CrossRunRow[]; counts: Record<string, number> }
  /** capture sink for cross-run query strings */
  crossRunQueries?: string[]
  models?: Array<Record<string, unknown>>
}

function wireApi(opts: WireOpts = {}) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method ?? "GET"

    // ── mutations / POSTs first ──
    if (path === "/v1/workflows/generate" && method === "POST") {
      return (opts.generate ?? (() => Promise.resolve({ nodes: [], edges: [] })))()
    }
    if (path === "/v1/workflows" && method === "POST") {
      return (opts.create ?? (() => Promise.resolve(wf({ id: "wf-new", name: "Created" }))))()
    }
    let m: RegExpMatchArray | null
    if ((m = path.match(/^\/v1\/workflows\/([^/?]+)\/execute$/)) && method === "POST") {
      return (opts.execute ?? (() => Promise.resolve({ runId: "run-x", status: "succeeded", output: null, error: null, durationMs: 10 })))()
    }
    if ((m = path.match(/^\/v1\/workflows\/([^/?]+)$/)) && method === "DELETE") {
      return (opts.del ?? (() => Promise.resolve({})))()
    }
    if ((m = path.match(/^\/v1\/workflows\/([^/?]+)$/)) && method === "PUT") {
      return (opts.put ?? (() => Promise.resolve({})))()
    }

    // ── run polling / fan-out / checkpoints ──
    if ((m = path.match(/^\/v1\/workflows\/runs\/([^/?]+)\/instances$/))) {
      return Promise.resolve({ instances: [] })
    }
    if ((m = path.match(/^\/v1\/workflows\/runs\/([^/?]+)\/checkpoints$/))) {
      return Promise.resolve({ checkpoints: [] })
    }
    if (path.startsWith("/v1/workflows/runs?")) {
      opts.crossRunQueries?.push(path)
      return Promise.resolve(opts.crossRuns ?? { runs: [], counts: {} })
    }
    if ((m = path.match(/^\/v1\/workflows\/runs\/([^/?]+)$/))) {
      const r = opts.runs?.[m[1]]
      if (!r) return NEVER
      return Promise.resolve(r)
    }

    // ── reads ──
    if (path === "/v1/workflows") {
      if (opts.workflows === undefined) return NEVER
      return Promise.resolve({ workflows: opts.workflows })
    }
    if ((m = path.match(/^\/v1\/workflows\/([^/?]+)$/)) && method === "GET") {
      const d = opts.details?.[m[1]]
      if (!d) return NEVER
      return Promise.resolve(d)
    }

    // ── palette / entity lists ──
    if (path === "/v1/assistants") return Promise.resolve({ assistants: [] })
    if (path === "/v1/agents") return Promise.resolve({ agents: [] })
    if (path.startsWith("/v1/tools")) return Promise.resolve({ tools: [] })
    if (path === "/v1/mcp") return Promise.resolve({ servers: [] })
    if (path.startsWith("/v1/skills")) return Promise.resolve({ skills: [] })
    if (path.startsWith("/v1/models")) return Promise.resolve({ models: opts.models ?? [] })
    if (path === "/v1/integrations") return Promise.resolve({ integrations: [] })

    return Promise.resolve(undefined)
  })
}

// ── harness ──────────────────────────────────────────────────────────────────

// Track every client so afterEach can tear down its query cache - the run/
// instance/checkpoint queries carry a `refetchInterval`, and without an
// explicit clear their poll timers survive unmount and keep the worker's
// event loop alive, which stalls the run at teardown.
const liveClients: QueryClient[] = []

function makeClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
  liveClients.push(client)
  return client
}

function renderPage() {
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const utils = render(<Workflows />, { wrapper })
  return { client, ...utils }
}

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi({ workflows: [] })
})

afterEach(() => {
  // Cancel + drop every query (stops the lingering refetchInterval timers).
  for (const c of liveClients) {
    c.cancelQueries()
    c.clear()
    c.unmount()
  }
  liveClients.length = 0
  vi.clearAllMocks()
})

// ════════════════════════════════════════════════════════════════════════════
// List view + tabs
// ════════════════════════════════════════════════════════════════════════════

describe("Workflows - list view", () => {
  it("shows the loading spinner while the list query is in flight", () => {
    wireApi({ workflows: undefined })
    const { container } = renderPage()
    expect(container.querySelector(".animate-spin")).toBeTruthy()
  })

  it("renders the empty state when there are no workflows", async () => {
    wireApi({ workflows: [] })
    renderPage()
    expect(await screen.findByText("No workflows yet")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Create your first workflow/ })).toBeInTheDocument()
  })

  it("renders the heading, tabs, and action buttons", async () => {
    wireApi({ workflows: [] })
    renderPage()
    await screen.findByText("No workflows yet")
    expect(screen.getByRole("heading", { name: "Workflows" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /AI Generate/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /New Workflow/ })).toBeInTheDocument()
  })

  it("renders a card per workflow with counts and the formatted date", async () => {
    wireApi({
      workflows: [
        wf({ id: "a", name: "Alpha", description: "first", node_count: 3, edge_count: 2 }),
        wf({ id: "b", name: "Beta", description: null, node_count: 0, edge_count: 0 }),
      ],
    })
    renderPage()
    expect(await screen.findByText("Alpha")).toBeInTheDocument()
    expect(screen.getByText("Beta")).toBeInTheDocument()
    expect(screen.getByText("first")).toBeInTheDocument()
    expect(screen.getByText("3 nodes")).toBeInTheDocument()
    // both 0-count cards render "0 nodes"; use getAllByText
    expect(screen.getAllByText("0 nodes").length).toBeGreaterThanOrEqual(1)
  })

  it("opens the create dialog, derives a slug, and POSTs a new workflow", async () => {
    const user = userEvent.setup()
    const create = vi.fn().mockResolvedValue(wf({ id: "wf-new" }))
    wireApi({ workflows: [], create, details: { "wf-new": wf({ id: "wf-new" }) } })
    renderPage()
    await screen.findByText("No workflows yet")

    await user.click(screen.getByRole("button", { name: /New Workflow/ }))
    await screen.findByText("New Workflow", { selector: "h2" })

    const input = screen.getByPlaceholderText("My Workflow")
    await user.type(input, "Hello World!")
    // slug preview reflects the sanitized name
    expect(screen.getByText("hello-world")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Create" }))
    await waitFor(() => expect(create).toHaveBeenCalled())
    const call = apiFetchMock.mock.calls.find((c) => c[0] === "/v1/workflows" && c[1]?.method === "POST")!
    const body = JSON.parse(call[1].body as string)
    expect(body).toMatchObject({ name: "Hello World!", slug: "hello-world" })
  })

  it("closes the create dialog via Cancel without POSTing", async () => {
    const user = userEvent.setup()
    wireApi({ workflows: [] })
    renderPage()
    await screen.findByText("No workflows yet")
    await user.click(screen.getByRole("button", { name: /New Workflow/ }))
    await screen.findByText("New Workflow", { selector: "h2" })
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByText("New Workflow", { selector: "h2" })).not.toBeInTheDocument())
  })

  it("disables Create while the name is empty", async () => {
    const user = userEvent.setup()
    wireApi({ workflows: [] })
    renderPage()
    await screen.findByText("No workflows yet")
    await user.click(screen.getByRole("button", { name: /New Workflow/ }))
    await screen.findByText("New Workflow", { selector: "h2" })
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled()
  })

  it("deletes a workflow from the card and invalidates the list", async () => {
    const user = userEvent.setup()
    const del = vi.fn().mockResolvedValue({})
    wireApi({ workflows: [wf({ id: "a", name: "Alpha" })], del })
    const { client } = renderPage()
    const invalidate = vi.spyOn(client, "invalidateQueries")
    const card = (await screen.findByText("Alpha")).closest("div.group") as HTMLElement
    // The delete button is the icon-only button inside the header row.
    const delBtn = within(card).getAllByRole("button")[0]
    await user.click(delBtn)
    await waitFor(() => expect(del).toHaveBeenCalled())
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/workflows/a", { method: "DELETE" })
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["workflows"] }))
  })
})

// ════════════════════════════════════════════════════════════════════════════
// Card run → result modal
// ════════════════════════════════════════════════════════════════════════════

describe("Workflows - card Run + result modal", () => {
  it("runs a workflow from the card and shows a succeeded file result", async () => {
    const user = userEvent.setup()
    const execute = vi.fn().mockResolvedValue({
      runId: "run-1",
      status: "succeeded",
      output: { file: { id: "file-9", filename: "report.pdf", mime_type: "application/pdf", size_bytes: 2048 } },
      error: null,
      durationMs: 1234,
    })
    wireApi({ workflows: [wf({ id: "a", name: "Alpha" })], execute })
    renderPage()
    const card = (await screen.findByText("Alpha")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: /Run/ }))

    expect(await screen.findByText("Succeeded")).toBeInTheDocument()
    expect(screen.getByText("report.pdf")).toBeInTheDocument()
    expect(screen.getByText("1234 ms")).toBeInTheDocument()
    // file size is humanized to KB
    expect(screen.getByText(/2\.0 KB/)).toBeInTheDocument()
    const open = screen.getByRole("link", { name: "Open" })
    expect(open).toHaveAttribute("href", "/v1/files/file-9/serve")
    const dl = screen.getByRole("link", { name: "Download" })
    expect(dl).toHaveAttribute("href", "/v1/files/file-9/serve?download=1")
  })

  it("shows a passthrough value when the result has no file", async () => {
    const user = userEvent.setup()
    const execute = vi.fn().mockResolvedValue({
      runId: "run-2",
      status: "succeeded",
      output: { value: "hello passthrough" },
      error: null,
      durationMs: 50,
    })
    wireApi({ workflows: [wf({ id: "a", name: "Alpha" })], execute })
    renderPage()
    const card = (await screen.findByText("Alpha")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: /Run/ }))
    expect(await screen.findByText("hello passthrough")).toBeInTheDocument()
    expect(screen.getByText("Output value")).toBeInTheDocument()
  })

  it("shows the empty-output note when succeeded with no value", async () => {
    const user = userEvent.setup()
    const execute = vi.fn().mockResolvedValue({
      runId: "run-3",
      status: "succeeded",
      output: null,
      error: null,
      durationMs: 5,
    })
    wireApi({ workflows: [wf({ id: "a", name: "Alpha" })], execute })
    renderPage()
    const card = (await screen.findByText("Alpha")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: /Run/ }))
    expect(await screen.findByText(/No output produced/)).toBeInTheDocument()
  })

  it("surfaces a failed run error in the modal", async () => {
    const user = userEvent.setup()
    const execute = vi.fn().mockRejectedValue(new Error("executor exploded"))
    wireApi({ workflows: [wf({ id: "a", name: "Alpha" })], execute })
    renderPage()
    const card = (await screen.findByText("Alpha")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: /Run/ }))
    expect(await screen.findByText("Failed")).toBeInTheDocument()
    expect(screen.getByText("executor exploded")).toBeInTheDocument()
  })

  it("closes the result modal via the X button", async () => {
    const user = userEvent.setup()
    const execute = vi.fn().mockResolvedValue({ runId: "r", status: "succeeded", output: { value: "v" }, error: null, durationMs: 1 })
    wireApi({ workflows: [wf({ id: "a", name: "Alpha" })], execute })
    renderPage()
    const card = (await screen.findByText("Alpha")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: /Run/ }))
    const heading = await screen.findByText("Run result")
    const modal = heading.closest(".fixed") as HTMLElement
    // The X button is the only <button> in the modal (Open/Download are <a>).
    await user.click(within(modal).getByRole("button"))
    await waitFor(() => expect(screen.queryByText("Run result")).not.toBeInTheDocument())
  })
})

// ════════════════════════════════════════════════════════════════════════════
// AI Generate (list page)
// ════════════════════════════════════════════════════════════════════════════

describe("Workflows - AI Generate dialog (list page)", () => {
  it("opens, lists example prompts, and shows a model select", async () => {
    const user = userEvent.setup()
    wireApi({
      workflows: [],
      models: [
        { name: "claude-opus-4", tier: "high", provider: "anthropic", enabled: true, favorited: true, health_status: "working" },
        { name: "claude-sonnet-4-6", tier: "mid", provider: "anthropic", enabled: true, favorited: true, health_status: "working" },
      ],
    })
    renderPage()
    await screen.findByText("No workflows yet")
    await user.click(screen.getByRole("button", { name: /AI Generate/ }))
    expect(await screen.findByRole("heading", { name: /Generate workflow with AI/ })).toBeInTheDocument()
    // example prompt chips
    expect(screen.getByText(/When a webhook fires/)).toBeInTheDocument()
    // model dropdown default option + the opus favorite (sonnet-4-6 is filtered out)
    expect(screen.getByText("Default (claude-sonnet-4-6)")).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText(/claude-opus-4 - anthropic/)).toBeInTheDocument())
  })

  it("clicking an example fills the textarea", async () => {
    const user = userEvent.setup()
    wireApi({ workflows: [] })
    renderPage()
    await screen.findByText("No workflows yet")
    await user.click(screen.getByRole("button", { name: /AI Generate/ }))
    await screen.findByRole("heading", { name: /Generate workflow with AI/ })
    await user.click(screen.getByText(/Trigger nightly/))
    const textarea = screen.getByPlaceholderText(/Describe the workflow/) as HTMLTextAreaElement
    expect(textarea.value).toMatch(/Trigger nightly/)
  })

  it("disables Generate until the prompt is non-empty", async () => {
    const user = userEvent.setup()
    wireApi({ workflows: [] })
    renderPage()
    await screen.findByText("No workflows yet")
    await user.click(screen.getByRole("button", { name: /AI Generate/ }))
    await screen.findByRole("heading", { name: /Generate workflow with AI/ })
    expect(screen.getByRole("button", { name: /^Generate$/ })).toBeDisabled()
  })

  it("generates → creates a workflow → opens the editor", async () => {
    const user = userEvent.setup()
    const generate = vi.fn().mockResolvedValue({ nodes: [triggerNode], edges: [] })
    const create = vi.fn().mockResolvedValue(wf({ id: "wf-gen", name: "Gen", nodes: [triggerNode], edges: [] }))
    wireApi({
      workflows: [],
      generate,
      create,
      details: { "wf-gen": wf({ id: "wf-gen", name: "Gen", nodes: [triggerNode], edges: [] }) },
    })
    renderPage()
    await screen.findByText("No workflows yet")
    await user.click(screen.getByRole("button", { name: /AI Generate/ }))
    await screen.findByRole("heading", { name: /Generate workflow with AI/ })
    await user.type(screen.getByPlaceholderText(/Describe the workflow/), "make a thing")
    await user.click(screen.getByRole("button", { name: /^Generate$/ }))

    await waitFor(() => expect(generate).toHaveBeenCalled())
    const genCall = apiFetchMock.mock.calls.find((c) => c[0] === "/v1/workflows/generate")!
    expect(JSON.parse(genCall[1].body as string)).toMatchObject({ description: "make a thing" })
    await waitFor(() => expect(create).toHaveBeenCalled())
    // editor opens - the canvas appears
    expect(await screen.findByTestId("rf-canvas")).toBeInTheDocument()
  })

  it("surfaces a generate error and offers Retry", async () => {
    const user = userEvent.setup()
    const generate = vi.fn().mockRejectedValue(new Error("model timeout"))
    wireApi({ workflows: [], generate })
    renderPage()
    await screen.findByText("No workflows yet")
    await user.click(screen.getByRole("button", { name: /AI Generate/ }))
    await screen.findByRole("heading", { name: /Generate workflow with AI/ })
    await user.type(screen.getByPlaceholderText(/Describe the workflow/), "boom")
    await user.click(screen.getByRole("button", { name: /^Generate$/ }))
    expect(await screen.findByText("model timeout")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument()
  })

  it("closes the AI dialog via Cancel", async () => {
    const user = userEvent.setup()
    wireApi({ workflows: [] })
    renderPage()
    await screen.findByText("No workflows yet")
    await user.click(screen.getByRole("button", { name: /AI Generate/ }))
    await screen.findByRole("heading", { name: /Generate workflow with AI/ })
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("heading", { name: /Generate workflow with AI/ })).not.toBeInTheDocument())
  })
})

// ════════════════════════════════════════════════════════════════════════════
// Runs tab (cross-workflow runs list)
// ════════════════════════════════════════════════════════════════════════════

describe("Workflows - Runs tab", () => {
  it("switches to the Runs tab and shows the empty state", async () => {
    const user = userEvent.setup()
    wireApi({ workflows: [], crossRuns: { runs: [], counts: {} } })
    renderPage()
    await screen.findByText("No workflows yet")
    await user.click(screen.getByRole("button", { name: /Runs/ }))
    expect(await screen.findByText(/No runs match the current filters/)).toBeInTheDocument()
    // the AI Generate / New Workflow buttons are hidden on the runs tab
    expect(screen.queryByRole("button", { name: /New Workflow/ })).not.toBeInTheDocument()
  })

  it("renders a table row per cross-workflow run with status pill and trigger", async () => {
    const user = userEvent.setup()
    wireApi({
      workflows: [],
      crossRuns: {
        runs: [
          crossRun({ id: "run-aaaaaaaa1111", workflow_name: "Nightly", status: "succeeded", triggered_by: "schedule", duration_ms: 2500 }),
          crossRun({ id: "run-bbbbbbbb2222", workflow_name: "Webhook flow", status: "failed", triggered_by: "webhook", duration_ms: null }),
          crossRun({ id: "run-cccccccc3333", workflow_name: "Live one", status: "running", triggered_by: "manual", duration_ms: null }),
        ],
        counts: { succeeded: 5, failed: 2, running: 1 },
      },
    })
    renderPage()
    await screen.findByText("No workflows yet")
    await user.click(screen.getByRole("button", { name: /Runs/ }))

    expect(await screen.findByText("Nightly")).toBeInTheDocument()
    expect(screen.getByText("Webhook flow")).toBeInTheDocument()
    expect(screen.getByText("Live one")).toBeInTheDocument()
    // status pills
    expect(screen.getByText("succeeded")).toBeInTheDocument()
    expect(screen.getByText("failed")).toBeInTheDocument()
    expect(screen.getByText("running")).toBeInTheDocument()
    // trigger cells - "schedule" also appears as a <select> option, so scope
    // the assertion to the table body.
    const table = screen.getByRole("table")
    expect(within(table).getByText("schedule")).toBeInTheDocument()
    expect(within(table).getByText("webhook")).toBeInTheDocument()
    // duration formatting: 2500ms → "2.5s" (sub-minute, one decimal); null → "-"
    expect(within(table).getByText("2.5s")).toBeInTheDocument()
    expect(within(table).getAllByText("-").length).toBeGreaterThanOrEqual(1)
    // status filter counts appear in the filter buttons
    expect(screen.getByRole("button", { name: /succeeded \(5\)/ })).toBeInTheDocument()
  })

  it("applies status + trigger + search filters into the query string", async () => {
    const user = userEvent.setup()
    const crossRunQueries: string[] = []
    wireApi({
      workflows: [],
      crossRuns: { runs: [], counts: {} },
      crossRunQueries,
    })
    renderPage()
    await screen.findByText("No workflows yet")
    await user.click(screen.getByRole("button", { name: /Runs/ }))
    await screen.findByText(/No runs match/)

    // status filter
    await user.click(screen.getByRole("button", { name: /^failed/ }))
    // trigger filter
    await user.selectOptions(screen.getByRole("combobox"), "webhook")
    // search
    await user.type(screen.getByPlaceholderText(/Search workflow name/), "nightly")

    await waitFor(() => {
      expect(crossRunQueries.some((q) => q.includes("status=failed"))).toBe(true)
      expect(crossRunQueries.some((q) => q.includes("triggered_by=webhook"))).toBe(true)
      expect(crossRunQueries.some((q) => q.includes("search=nightly"))).toBe(true)
    })
  })

  it("clicking a run row opens that workflow in the editor", async () => {
    const user = userEvent.setup()
    wireApi({
      workflows: [],
      crossRuns: { runs: [crossRun({ id: "run-zzz", workflow_id: "wf-7", workflow_name: "Target WF" })], counts: {} },
      details: { "wf-7": wf({ id: "wf-7", name: "Target WF", nodes: [triggerNode], edges: [] }) },
    })
    renderPage()
    await screen.findByText("No workflows yet")
    await user.click(screen.getByRole("button", { name: /Runs/ }))
    await user.click(await screen.findByText("Target WF"))
    expect(await screen.findByTestId("rf-canvas")).toBeInTheDocument()
  })

  it("refreshes the runs list when Refresh is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ workflows: [], crossRuns: { runs: [], counts: {} } })
    renderPage()
    await screen.findByText("No workflows yet")
    await user.click(screen.getByRole("button", { name: /Runs/ }))
    await screen.findByText(/No runs match/)
    apiFetchMock.mockClear()
    // Refresh is the only icon button in the filter row.
    const refreshBtn = screen.getByTitle("Refresh")
    await user.click(refreshBtn)
    await waitFor(() => expect(apiFetchMock.mock.calls.some((c) => String(c[0]).startsWith("/v1/workflows/runs?"))).toBe(true))
  })
})

// ════════════════════════════════════════════════════════════════════════════
// Editor view - opened by clicking Edit on a card
// ════════════════════════════════════════════════════════════════════════════

async function openEditor(over: Partial<Wf> = {}) {
  const user = userEvent.setup()
  const detail = wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode, toolNode], edges: [edge1], ...over })
  const baseOpts: WireOpts = {
    workflows: [wf({ id: "wf-1", name: "My Workflow" })],
    details: { "wf-1": detail },
  }
  return { user, detail, baseOpts }
}

describe("Workflows - editor shell", () => {
  it("opens the editor from the card Edit button and renders the canvas", async () => {
    const { user, baseOpts } = await openEditor()
    wireApi(baseOpts)
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))

    const canvas = await screen.findByTestId("rf-canvas")
    // two nodes from the detail graph (trigger + tool)
    expect(canvas).toHaveAttribute("data-node-count", "2")
    expect(canvas).toHaveAttribute("data-edge-count", "1")
    // toolbar shows node/edge counts
    expect(screen.getByText(/2 nodes/)).toBeInTheDocument()
    // palette sidebar
    expect(screen.getByPlaceholderText("Search nodes...")).toBeInTheDocument()
  })

  it("navigates back to the list view via the back arrow", async () => {
    const { user, baseOpts } = await openEditor()
    wireApi(baseOpts)
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")

    // The back arrow is the first toolbar button (ArrowLeft icon).
    const toolbar = screen.getByText(/2 nodes/).closest("div")!.parentElement!.parentElement as HTMLElement
    const backBtn = within(toolbar).getAllByRole("button")[0]
    await user.click(backBtn)
    expect(await screen.findByRole("button", { name: /New Workflow/ })).toBeInTheDocument()
  })

  it("shows a validation badge for the output-less / disconnected graph", async () => {
    // trigger(mode) + tool with an edge → tool has no outbound (warning) and the
    // graph has no output node (warning), and NO errors (the trigger has a
    // mode), so the badge renders the amber "N warnings" variant.
    const { user } = await openEditor()
    const triggerWithMode = { id: "trigger-1", type: "trigger", position: { x: 0, y: 0 }, data: { label: "Start", mode: "manual" } }
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerWithMode, toolNode], edges: [edge1] }) },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")
    // warnings exist → badge text "N warning(s)"
    expect(await screen.findByRole("button", { name: /warning/ })).toBeInTheDocument()
  })

  it("opens the validation panel and lists issues", async () => {
    // A bare tool node with no trigger → guaranteed errors (no trigger,
    // tool missing entity / disconnected).
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [{ id: "tool-x", type: "tool", position: { x: 0, y: 0 }, data: { label: "Tool" } }], edges: [] }) },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")

    const badge = await screen.findByRole("button", { name: /error/ })
    await user.click(badge)
    // panel lists the no-trigger error
    expect(await screen.findByText(/has no Trigger node/)).toBeInTheDocument()
  })

  it("disables Run when validation has errors", async () => {
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [{ id: "tool-x", type: "tool", position: { x: 0, y: 0 }, data: { label: "Tool" } }], edges: [] }) },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")
    expect(screen.getByRole("button", { name: /Run/ })).toBeDisabled()
  })
})

// ════════════════════════════════════════════════════════════════════════════
// Editor - save, rename, node inspector
// ════════════════════════════════════════════════════════════════════════════

describe("Workflows - editor save + rename", () => {
  it("saves the graph (PUT nodes/edges) and shows the Saved state", async () => {
    const put = vi.fn().mockResolvedValue({})
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode, toolNode], edges: [edge1] }) },
      put,
    })
    const { client } = renderPage()
    const invalidate = vi.spyOn(client, "invalidateQueries")
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")

    await user.click(screen.getByRole("button", { name: /Save/ }))
    await waitFor(() => expect(put).toHaveBeenCalled())
    const putCall = apiFetchMock.mock.calls.find((c) => c[0] === "/v1/workflows/wf-1" && c[1]?.method === "PUT")!
    const body = JSON.parse(putCall[1].body as string)
    expect(body).toHaveProperty("nodes")
    expect(body).toHaveProperty("edges")
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["workflows"] }))
    expect(await screen.findByText("Saved")).toBeInTheDocument()
  })

  it("renames the workflow inline via PUT { name }", async () => {
    const put = vi.fn().mockResolvedValue({})
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode], edges: [] }) },
      put,
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")

    // click the title to enter edit mode
    await user.click(screen.getByRole("button", { name: "My Workflow" }))
    const input = screen.getByDisplayValue("My Workflow")
    await user.clear(input)
    await user.type(input, "Renamed WF{Enter}")
    await waitFor(() => expect(put).toHaveBeenCalled())
    const renameCall = apiFetchMock.mock.calls.find(
      (c) => c[0] === "/v1/workflows/wf-1" && c[1]?.method === "PUT" && JSON.parse(c[1].body as string).name,
    )!
    expect(JSON.parse(renameCall[1].body as string)).toMatchObject({ name: "Renamed WF" })
  })

  it("cancels an inline rename with Escape (no PUT)", async () => {
    const put = vi.fn().mockResolvedValue({})
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode], edges: [] }) },
      put,
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")
    await user.click(screen.getByRole("button", { name: "My Workflow" }))
    const input = screen.getByDisplayValue("My Workflow")
    await user.clear(input)
    await user.type(input, "throwaway{Escape}")
    // back to the button form; no rename PUT fired
    await waitFor(() => expect(screen.getByRole("button", { name: "My Workflow" })).toBeInTheDocument())
    expect(apiFetchMock.mock.calls.some((c) => c[0] === "/v1/workflows/wf-1" && c[1]?.method === "PUT" && JSON.parse(c[1].body as string).name)).toBe(false)
  })
})

describe("Workflows - node inspector", () => {
  it("opens the inspector when a node is clicked and renders the spec", async () => {
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode, toolNode], edges: [edge1] }) },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")

    // click the trigger node proxy from the stub canvas
    await user.click(screen.getByTestId("rf-node-trigger-1"))
    // SpecForm renders the trigger spec description
    expect(await screen.findByText(/Choose what starts this workflow/)).toBeInTheDocument()
    // inspector header shows the node type
    expect(screen.getByText("Node")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Delete node/ })).toBeInTheDocument()
  })

  it("deletes a node from the inspector and updates the canvas count", async () => {
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode, toolNode], edges: [edge1] }) },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    let canvas = await screen.findByTestId("rf-canvas")
    expect(canvas).toHaveAttribute("data-node-count", "2")

    await user.click(screen.getByTestId("rf-node-tool-1"))
    await user.click(await screen.findByRole("button", { name: /Delete node/ }))

    canvas = await screen.findByTestId("rf-canvas")
    await waitFor(() => expect(canvas).toHaveAttribute("data-node-count", "1"))
  })

  it("toggles Developer mode in the inspector (persists to localStorage)", async () => {
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode], edges: [] }) },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")
    await user.click(screen.getByTestId("rf-node-trigger-1"))

    const devToggle = await screen.findByRole("checkbox")
    expect(devToggle).not.toBeChecked()
    await user.click(devToggle)
    expect(devToggle).toBeChecked()
    expect(localStorage.getItem("sc.workflow.developerMode")).toBe("1")
    // Developer mode reveals the raw node Identity block.
    expect(await screen.findByText("Identity")).toBeInTheDocument()
  })

  it("closes the inspector via its X button", async () => {
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode], edges: [] }) },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")
    await user.click(screen.getByTestId("rf-node-trigger-1"))
    const closeBtn = await screen.findByTitle("Close inspector")
    await user.click(closeBtn)
    await waitFor(() => expect(screen.queryByText("Node")).not.toBeInTheDocument())
  })
})

// ════════════════════════════════════════════════════════════════════════════
// Palette sidebar
// ════════════════════════════════════════════════════════════════════════════

describe("Workflows - palette sidebar", () => {
  it("renders built-in categories and filters them by search", async () => {
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode], edges: [] }) },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")

    // Triggers category is expanded by default; "Start" item is visible.
    expect(screen.getByText("Triggers")).toBeInTheDocument()
    expect(screen.getByText("Start")).toBeInTheDocument()
    expect(screen.getByText("Logic")).toBeInTheDocument()

    // search filters the catalog
    const search = screen.getByPlaceholderText("Search nodes...")
    await user.type(search, "telegram")
    expect(await screen.findByText("Telegram message")).toBeInTheDocument()
    expect(screen.queryByText("Start")).not.toBeInTheDocument()
  })

  it("expands a collapsed category on click", async () => {
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode], edges: [] }) },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")

    // Logic items are hidden until the category is expanded.
    expect(screen.queryByText("Condition")).not.toBeInTheDocument()
    await user.click(screen.getByText("Logic"))
    expect(await screen.findByText("Condition")).toBeInTheDocument()
    expect(screen.getByText("Loop")).toBeInTheDocument()
  })

  it("collapses + re-expands the palette rail (persists to localStorage)", async () => {
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode], edges: [] }) },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")

    await user.click(screen.getByTitle("Collapse palette"))
    expect(localStorage.getItem("sc.workflow.paletteCollapsed")).toBe("1")
    // collapsed rail shows the "Show node palette" button
    const showBtn = await screen.findByTitle("Show node palette")
    await user.click(showBtn)
    expect(await screen.findByPlaceholderText("Search nodes...")).toBeInTheDocument()
    expect(localStorage.getItem("sc.workflow.paletteCollapsed")).toBe("0")
  })
})

// ════════════════════════════════════════════════════════════════════════════
// Editor - Run + run-result panel + per-node painting
// ════════════════════════════════════════════════════════════════════════════

describe("Workflows - editor Run + result panel", () => {
  // A graph that passes validation: trigger → output(run_result), with the
  // output node fully configured so validateGraph has zero errors.
  const okOutput = {
    id: "output-1",
    type: "output",
    position: { x: 200, y: 0 },
    data: { label: "Output", output_kind: "run_result" },
  }
  const okTrigger = { id: "trigger-1", type: "trigger", position: { x: 0, y: 0 }, data: { label: "Start", mode: "manual" } }
  const okEdge = { id: "e-ok", source: "trigger-1", target: "output-1" }

  it("runs the workflow, polls the run, and auto-opens the result panel", async () => {
    const { user } = await openEditor()
    const execute = vi.fn().mockResolvedValue({ runId: "run-42", status: "running", error: null })
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [okTrigger, okOutput], edges: [okEdge] }) },
      execute,
      put: () => Promise.resolve({}),
      runs: {
        "run-42": {
          run: { id: "run-42", status: "succeeded", output: { value: "final answer" }, error_message: null, duration_ms: 321 },
          nodes: [
            { id: "nr-1", node_id: "trigger-1", node_type: "trigger", node_subtype: null, status: "succeeded", output_payload: null, error_message: null, duration_ms: 5 },
            { id: "nr-2", node_id: "output-1", node_type: "output", node_subtype: null, status: "succeeded", output_payload: { value: "final answer" }, error_message: null, duration_ms: 10 },
          ],
        },
      },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")

    const runBtn = screen.getByRole("button", { name: /Run/ })
    expect(runBtn).not.toBeDisabled()
    await user.click(runBtn)

    await waitFor(() => expect(execute).toHaveBeenCalled())
    // save-before-run PUT + execute POST both fire
    expect(apiFetchMock.mock.calls.some((c) => c[0] === "/v1/workflows/wf-1" && c[1]?.method === "PUT")).toBe(true)
    // result panel auto-opens on success and shows the passthrough value
    expect(await screen.findByText("final answer")).toBeInTheDocument()
    expect(screen.getByText(/in 321 ms/)).toBeInTheDocument()
  })

  it("shows the failed run panel with the error message", async () => {
    const { user } = await openEditor()
    const execute = vi.fn().mockResolvedValue({ runId: "run-bad", status: "running", error: null })
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [okTrigger, okOutput], edges: [okEdge] }) },
      execute,
      put: () => Promise.resolve({}),
      runs: {
        "run-bad": {
          run: { id: "run-bad", status: "failed", output: null, error_message: "node blew up", duration_ms: 99 },
          nodes: [
            { id: "nr-1", node_id: "output-1", node_type: "output", node_subtype: null, status: "failed", output_payload: null, error_message: "node blew up", duration_ms: 99 },
          ],
        },
      },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")
    await user.click(screen.getByRole("button", { name: /Run/ }))

    expect(await screen.findByText("Run failed")).toBeInTheDocument()
    expect(screen.getByText("node blew up")).toBeInTheDocument()
    expect(screen.getByText(/Failed at:/)).toBeInTheDocument()
  })

  it("surfaces a run-trigger error (execute rejects)", async () => {
    const { user } = await openEditor()
    const execute = vi.fn().mockRejectedValue(new Error("cannot reach executor"))
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [okTrigger, okOutput], edges: [okEdge] }) },
      execute,
      put: () => Promise.resolve({}),
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")
    await user.click(screen.getByRole("button", { name: /Run/ }))
    expect(await screen.findByText(/Run error: cannot reach executor/)).toBeInTheDocument()
  })

  it("toggles the result panel via the View/Hide result button", async () => {
    const { user } = await openEditor()
    const execute = vi.fn().mockResolvedValue({ runId: "run-7", status: "running", error: null })
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [okTrigger, okOutput], edges: [okEdge] }) },
      execute,
      put: () => Promise.resolve({}),
      runs: {
        "run-7": {
          run: { id: "run-7", status: "succeeded", output: { value: "result text" }, error_message: null, duration_ms: 12 },
          nodes: [
            { id: "nr-1", node_id: "trigger-1", node_type: "trigger", node_subtype: null, status: "succeeded", output_payload: null, error_message: null, duration_ms: 1 },
          ],
        },
      },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")
    await user.click(screen.getByRole("button", { name: "Run" }))
    await screen.findByText("result text")

    // Auto-opened → the toolbar toggle reads "Hide result". Use fireEvent
    // (via the toggle button) to flip the panel closed; the page re-renders
    // on every run-poll tick, so assert the outcome with waitFor rather than
    // chaining userEvent actions through the churn.
    const hideBtn = await screen.findByRole("button", { name: /Hide result/ })
    hideBtn.click()
    await waitFor(() => expect(screen.queryByText("result text")).not.toBeInTheDocument())
    // The toggle now offers to re-open.
    const viewBtn = screen.getByRole("button", { name: /View result/ })
    viewBtn.click()
    expect(await screen.findByText("result text")).toBeInTheDocument()
  })
})

// ════════════════════════════════════════════════════════════════════════════
// Editor - context menu (group duplicate) + AI generate into canvas
// ════════════════════════════════════════════════════════════════════════════

describe("Workflows - editor group context menu", () => {
  it("opens the right-click menu on a group node and duplicates it", async () => {
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode, groupNode], edges: [] }) },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    let canvas = await screen.findByTestId("rf-canvas")
    expect(canvas).toHaveAttribute("data-node-count", "2")

    // right-click the group node proxy
    await user.pointer({ keys: "[MouseRight>]", target: screen.getByTestId("rf-node-group-1") })
    const dup = await screen.findByRole("button", { name: /Duplicate Group/ })
    await user.click(dup)

    canvas = await screen.findByTestId("rf-canvas")
    await waitFor(() => expect(canvas).toHaveAttribute("data-node-count", "3"))
  })

  it("does not open the menu when right-clicking a non-group node", async () => {
    const { user } = await openEditor()
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode, toolNode], edges: [edge1] }) },
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")
    await user.pointer({ keys: "[MouseRight>]", target: screen.getByTestId("rf-node-tool-1") })
    expect(screen.queryByRole("button", { name: /Duplicate Group/ })).not.toBeInTheDocument()
  })
})

describe("Workflows - editor AI generate", () => {
  it("opens the in-editor AI dialog and adds the generated graph to the canvas", async () => {
    const { user } = await openEditor()
    const generate = vi.fn().mockResolvedValue({
      nodes: [{ id: "gen-1", type: "assistant", position: { x: 0, y: 0 }, data: { label: "Gen assistant" } }],
      edges: [],
    })
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode], edges: [] }) },
      generate,
    })
    renderPage()
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    let canvas = await screen.findByTestId("rf-canvas")
    expect(canvas).toHaveAttribute("data-node-count", "1")

    await user.click(screen.getByRole("button", { name: /AI Generate/ }))
    await screen.findByRole("heading", { name: /Generate workflow with AI/ })
    await user.type(screen.getByPlaceholderText(/Describe the workflow/), "add an assistant")
    await user.click(screen.getByRole("button", { name: /^Generate$/ }))

    // editor dialog offers two actions after a successful generation
    const addBtn = await screen.findByRole("button", { name: /Add to this canvas/ })
    expect(screen.getByRole("button", { name: /Save as new workflow/ })).toBeInTheDocument()
    await user.click(addBtn)

    canvas = await screen.findByTestId("rf-canvas")
    // existing 1 node + 1 merged node
    await waitFor(() => expect(canvas).toHaveAttribute("data-node-count", "2"))
  })

  it("saves the AI result as a brand-new workflow (POST /v1/workflows)", async () => {
    const { user } = await openEditor()
    const generate = vi.fn().mockResolvedValue({
      nodes: [{ id: "gen-1", type: "assistant", position: { x: 0, y: 0 }, data: { label: "Gen" } }],
      edges: [],
    })
    const create = vi.fn().mockResolvedValue(wf({ id: "wf-saved" }))
    wireApi({
      workflows: [wf({ id: "wf-1", name: "My Workflow" })],
      details: { "wf-1": wf({ id: "wf-1", name: "My Workflow", nodes: [triggerNode], edges: [] }) },
      generate,
      create,
    })
    const { client } = renderPage()
    const invalidate = vi.spyOn(client, "invalidateQueries")
    const card = (await screen.findByText("My Workflow")).closest("div.group") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Edit" }))
    await screen.findByTestId("rf-canvas")

    await user.click(screen.getByRole("button", { name: /AI Generate/ }))
    await screen.findByRole("heading", { name: /Generate workflow with AI/ })
    await user.type(screen.getByPlaceholderText(/Describe the workflow/), "save me as new")
    await user.click(screen.getByRole("button", { name: /^Generate$/ }))
    await user.click(await screen.findByRole("button", { name: /Save as new workflow/ }))

    await waitFor(() => expect(create).toHaveBeenCalled())
    const createCall = apiFetchMock.mock.calls.find((c) => c[0] === "/v1/workflows" && c[1]?.method === "POST")!
    expect(JSON.parse(createCall[1].body as string)).toMatchObject({ description: expect.stringContaining("save me as new") })
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["workflows"] }))
    // stays in the current editor (canvas still present)
    expect(screen.getByTestId("rf-canvas")).toBeInTheDocument()
  })
})
