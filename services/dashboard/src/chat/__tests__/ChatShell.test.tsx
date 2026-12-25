/**
 * ChatShell - the main chat screen (2985 lines). This suite drives the
 * SHELL'S OWN logic broadly: it renders the giant by stubbing the heavy
 * children (voice stack, canvas panel, composer sub-menus, attachment
 * tray, markdown) so the shell's state machine and wiring actually run.
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch  → path-routed vi.fn (conversations,
 *     projects, models, assistants, mcp, integrations, agents, skills,
 *     workstation status, context-health, artifacts, branch, reflect…).
 *   - `../sandcastles-runtime` → sendMessage / loadConversationMessages /
 *     submitFeedback / refineWithFlow captured so we can assert the POST
 *     /v1/chat payload (message, assistant, model, attachments) and feed
 *     synthetic assistant replies.
 *   - `../../hooks/useWebSocket` → captures the onEvent callback so tests
 *     can fire synthetic WS events (workstation_availability).
 *   - voice (`./voice/*`, speechSynthesis), canvas (`CanvasSidePanel`,
 *     `ResizeHandle`), composer (`PlusMenu`, `ImageGenDialog`),
 *     files (`AttachmentTray`, `DropOverlay`, `AttachmentBubble`),
 *     `ContextHealthRing`, react-markdown/remark-gfm → light test-id
 *     stand-ins that expose the props the shell passes.
 *   - useFileUploads → controllable stub so attachment-gating branches run.
 *
 * Lives in src/chat/__tests__/, so SUT is "../ChatShell", lib is
 * "../../lib/api", hooks are "../../hooks/x".
 */
import { describe, it, expect, vi, beforeEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"
import type { WsEvent } from "../../lib/ws"

// ── api seam ──────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({ apiFetch: vi.fn() }))

// ── runtime seam ──────────────────────────────────────────────────────────
const sendMessageMock = vi.fn()
const loadConversationMessagesMock = vi.fn()
const submitFeedbackMock = vi.fn()
const refineWithFlowMock = vi.fn()
vi.mock("../sandcastles-runtime", () => ({
  sendMessage: (...a: unknown[]) => sendMessageMock(...a),
  loadConversationMessages: (...a: unknown[]) => loadConversationMessagesMock(...a),
  submitFeedback: (...a: unknown[]) => submitFeedbackMock(...a),
  refineWithFlow: (...a: unknown[]) => refineWithFlowMock(...a),
}))

// ── websocket seam - capture the onEvent callback ─────────────────────────
let wsHandler: ((e: WsEvent) => void) | null = null
vi.mock("../../hooks/useWebSocket", () => ({
  useWebSocket: (cb: (e: WsEvent) => void) => {
    wsHandler = cb
    return { connected: true }
  },
}))

// ── markdown: light stand-in (real ESM stack is heavy) ────────────────────
vi.mock("react-markdown", () => ({
  default: ({ children }: { children: ReactNode }) => <div data-testid="markdown">{children}</div>,
}))
vi.mock("remark-gfm", () => ({ default: () => null }))

// ── voice stack ───────────────────────────────────────────────────────────
const ttsSpeakMock = vi.fn()
const ttsStopMock = vi.fn()
vi.mock("../voice/speechSynthesis", () => ({
  speak: (...a: unknown[]) => ttsSpeakMock(...a),
  stop: (...a: unknown[]) => ttsStopMock(...a),
}))
let micProps: { onTranscript?: (t: string, f: boolean) => void; onFinal?: (t: string) => void } = {}
vi.mock("../voice/MicButton", () => ({
  MicButton: (props: { onTranscript: (t: string, f: boolean) => void; onFinal: (t: string) => void }) => {
    micProps = props
    return <button data-testid="mic-button">mic</button>
  },
}))
vi.mock("../voice/SpeakerButton", () => ({
  // NB: deliberately does NOT render `text` - the real button reads the
  // message body, and echoing it here would duplicate every message text
  // in the DOM and break single-match `findByText` queries.
  SpeakerButton: ({ speakerId }: { speakerId: string }) => (
    <button data-testid="speaker-button" data-speaker={speakerId}>speak</button>
  ),
}))
vi.mock("../voice/VoiceSettingsPopover", () => ({
  VoiceSettingsPopover: () => <button data-testid="voice-settings">voice-settings</button>,
}))

// ── canvas ────────────────────────────────────────────────────────────────
vi.mock("../CanvasSidePanel", () => ({
  CanvasSidePanel: ({ artifactId, onClose }: { artifactId: string; onClose: () => void }) => (
    <div data-testid="canvas-panel">
      canvas:{artifactId}
      <button data-testid="canvas-close" onClick={onClose}>close</button>
    </div>
  ),
  ArtifactCard: ({ artifact, onOpen }: { artifact: { id: string; title: string }; onOpen: () => void }) => (
    <button data-testid="artifact-card" onClick={onOpen}>card:{artifact.title}</button>
  ),
}))
vi.mock("../canvas/ResizeHandle", () => ({
  ResizeHandle: () => <div data-testid="resize-handle" />,
}))

// ── composer sub-menus ────────────────────────────────────────────────────
let plusMenuProps: { onOpenImageGen?: () => void; onCreatedArtifact?: (id: string, action: string, conv: string) => void } = {}
vi.mock("../composer/PlusMenu", () => ({
  PlusMenu: (props: { onOpenImageGen: () => void; onCreatedArtifact: (id: string, a: string, c: string) => void }) => {
    plusMenuProps = props
    return (
      <button data-testid="plus-menu" onClick={() => props.onOpenImageGen()}>plus</button>
    )
  },
}))
vi.mock("../composer/ImageGenDialog", () => ({
  ImageGenDialog: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="image-gen-dialog">
      <button data-testid="image-gen-close" onClick={onClose}>x</button>
    </div>
  ),
}))

// ── files ─────────────────────────────────────────────────────────────────
vi.mock("../files/AttachmentTray", () => ({
  AttachmentTray: ({ items }: { items: unknown[] }) => (
    <div data-testid="attachment-tray">tray:{items.length}</div>
  ),
}))
vi.mock("../files/DropOverlay", () => ({
  DropOverlay: ({ visible }: { visible: boolean }) =>
    visible ? <div data-testid="drop-overlay">drop</div> : null,
}))
vi.mock("../files/AttachmentBubble", () => ({
  MessageAttachmentBubble: ({ file }: { file: { original_filename: string } }) => (
    <div data-testid="attachment-bubble">{file.original_filename}</div>
  ),
}))

// ── context health ring ───────────────────────────────────────────────────
vi.mock("../ContextHealthRing", () => ({
  ContextHealthRing: ({ onFork }: { onFork: () => void }) => (
    <button data-testid="context-health-ring" onClick={onFork}>health</button>
  ),
}))

// ── useFileUploads stub - controllable from the test ──────────────────────
type UploadsStub = {
  items: Array<{ status: string; file?: { id: string; original_filename: string; mime_type: string; size_bytes: number; status: string } }>
  addFiles: Mock
  remove: Mock
  retry: Mock
  clear: Mock
  readyIds: string[]
  allReady: boolean
  hasFailures: boolean
}
let uploadsStub: UploadsStub
vi.mock("../files/useFileUploads", () => ({
  useFileUploads: () => uploadsStub,
}))

import { apiFetch } from "../../lib/api"
import ChatShell from "../ChatShell"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ────────────────────────────────────────────────────────────────

const conversations = [
  { id: "conv-1", title: "First chat", updated_at: "2026-01-01T00:00:00Z", message_count: 2, starred: false, project_id: null, project_slug: null, project_name: null },
  { id: "conv-2", title: "Starred chat", updated_at: "2026-01-02T00:00:00Z", message_count: 5, starred: true, starred_at: "2026-01-02T00:00:00Z", project_id: "proj-1", project_slug: "alpha", project_name: "Alpha" },
]
const projects = [{ id: "proj-1", name: "Alpha", slug: "alpha", description: "alpha folder" }]
const models = [
  { id: "m1", name: "claude-sonnet", provider: "anthropic", tier: "balanced", enabled: true, favorited: true, is_free: false, health_status: "healthy" },
  { id: "m2", name: "gpt-free", provider: "openai", tier: "fast", enabled: true, favorited: true, is_free: true, health_status: "healthy" },
]
const assistants = [
  { slug: "scout", name: "Scout", description: "a scout", is_default: true, avatar_url: null },
]

function freshConvMessages() {
  return [
    { id: "uuid-user-0001-0001-0001-000000000001", role: "user", content: "Hello there", created_at: "2026-01-01T00:00:00Z" },
    { id: "uuid-asst-0002-0002-0002-000000000002", role: "assistant", content: "Hi! How can I help?", created_at: "2026-01-01T00:00:01Z", model_used: "claude-sonnet", assistant_slug: "scout" },
  ]
}

// Path-routed apiFetch. Returns sensible empty-ish payloads for everything
// the shell touches; tests can override individual paths via apiOverrides.
let apiOverrides: Record<string, unknown>
function routeApi(path: string): unknown {
  for (const key of Object.keys(apiOverrides)) {
    if (path.startsWith(key)) return apiOverrides[key]
  }
  if (path.startsWith("/v1/conversations?")) return { conversations, total: conversations.length }
  if (path.startsWith("/v1/projects")) return { projects }
  if (path.startsWith("/v1/models/dashboard")) return { models }
  if (path.startsWith("/v1/assistants/")) return { mcps: [] }
  if (path.startsWith("/v1/assistants")) return { assistants }
  if (path.startsWith("/v1/mcp")) return { servers: [] }
  if (path.startsWith("/v1/integrations")) return { integrations: [] }
  if (path.startsWith("/v1/agents")) return { agents: [] }
  if (path.startsWith("/v1/agent-runs/active")) return { runs: [] }
  if (path.startsWith("/v1/skills")) return { skills: [] }
  if (path.startsWith("/v1/workstation/status")) return { available: true }
  if (path.includes("/context-health")) return { context_health: null, model: null }
  if (path.includes("/artifacts")) return { artifacts: [] }
  return {}
}

function makeUploadsStub(over: Partial<UploadsStub> = {}): UploadsStub {
  return {
    items: [],
    addFiles: vi.fn(),
    remove: vi.fn(),
    retry: vi.fn(),
    clear: vi.fn(),
    readyIds: [],
    allReady: true,
    hasFailures: false,
    ...over,
  }
}

// ChatShell reads the active conversation id from `window.location.search`
// (?c=<id>) at mount - NOT from the router - and falls back to a module-level
// `lastConvId`. So to deterministically drive (and isolate) which chat is open
// we set the real jsdom location search here rather than via MemoryRouter.
//
// ChatShell also keeps a MODULE-LEVEL `lastConvId` that survives between
// tests (it isn't reset by RTL cleanup). When no convId is requested we click
// "New Chat" right after mount to force convId back to null - otherwise a
// prior test's conversation leaks into the header title and trips up
// single-match text queries.
async function renderShell(opts: { convId?: string } = {}) {
  const search = opts.convId ? `?c=${opts.convId}` : ""
  window.history.replaceState({}, "", `/chat${search}`)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const result = render(
    <MemoryRouter initialEntries={[`/chat${search}`]}>
      <QueryClientProvider client={qc}>
        <ChatShell />
      </QueryClientProvider>
    </MemoryRouter>,
  )
  if (!opts.convId) {
    // Reset any leaked lastConvId so empty-state intent is deterministic.
    const newChat = await screen.findByRole("button", { name: /New Chat/i })
    await act(async () => {
      newChat.click()
    })
  }
  // ChatShell keeps composer drafts in a module-level Map keyed by conversation
  // id (or "__new__"). That Map survives between tests, so a prior test's typed
  // text leaks into the textarea here. Clear it once on mount so each test
  // starts from an empty composer (the clear also resets the stored draft).
  const composer = await screen.findByPlaceholderText(/Message SandCastles/i)
  if ((composer as HTMLTextAreaElement).value !== "") {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set
      setter?.call(composer, "")
      composer.dispatchEvent(new Event("input", { bubbles: true }))
    })
  }
  return result
}

beforeEach(() => {
  vi.clearAllMocks()
  wsHandler = null
  micProps = {}
  plusMenuProps = {}
  apiOverrides = {}
  uploadsStub = makeUploadsStub()
  apiFetchMock.mockImplementation((path: string) => Promise.resolve(routeApi(path)))
  loadConversationMessagesMock.mockResolvedValue(freshConvMessages())
  sendMessageMock.mockResolvedValue({
    message: {
      id: "uuid-reply-0003-0003-0003-000000000003",
      role: "assistant",
      content: "Streamed assistant reply",
      model_used: "claude-sonnet",
      assistant_slug: "scout",
      created_at: "2026-01-01T00:00:02Z",
    },
    conversationId: "conv-new",
  })
  refineWithFlowMock.mockResolvedValue({
    refined: true, prompt: "refined!", original_prompt: "orig", rewritten_prompt: "refined!",
    skipped: false, fallback: false, retried: false,
    captured_all_details_first: null, captured_all_details_second: null,
    missing_or_uncertain: null, latency_ms: 5, cost_usd: 0,
  })
  submitFeedbackMock.mockResolvedValue(undefined)
  // jsdom localStorage: ensure a token so any token-gated paths behave
  window.localStorage.clear()
  window.localStorage.setItem("sandcastles_token", "test-token")
  // Quiet window.open / prompt for branch + new-folder paths.
  vi.spyOn(window, "open").mockImplementation(() => null)
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  })
})

// ── Tests ────────────────────────────────────────────────────────────────────

describe("ChatShell - initial render", () => {
  it("renders the empty state greeting and composer when no conversation is active", async () => {
    await renderShell()
    expect(await screen.findByText(/What can I help you with today\?/i)).toBeInTheDocument()
    // Composer placeholder textarea present.
    expect(screen.getByPlaceholderText(/Message SandCastles/i)).toBeInTheDocument()
    // Header shows "New conversation".
    expect(screen.getByText("New conversation")).toBeInTheDocument()
    // Footer disclaimer.
    expect(screen.getByText(/SandCastles can make mistakes/i)).toBeInTheDocument()
  })

  it("renders the conversation list in the sidebar (starred + unfiled sections)", async () => {
    await renderShell()
    expect(await screen.findByText("First chat")).toBeInTheDocument()
    expect(screen.getByText("Starred chat")).toBeInTheDocument()
    // Starred section header.
    expect(screen.getByText("Starred")).toBeInTheDocument()
  })

  it("loads + displays the populated message list when a conversation id is in the URL", async () => {
    await renderShell({ convId: "conv-1" })
    await waitFor(() => expect(loadConversationMessagesMock).toHaveBeenCalledWith("conv-1"))
    // User bubble text + assistant markdown content.
    expect(await screen.findByText("Hello there")).toBeInTheDocument()
    const markdowns = await screen.findAllByTestId("markdown")
    expect(markdowns.some((m) => m.textContent?.includes("Hi! How can I help?"))).toBe(true)
  })
})

describe("ChatShell - composer send", () => {
  it("typing + clicking send posts the message and appends the assistant reply", async () => {
    // Send into an EXISTING conversation so the optimistic messages aren't
    // wiped by the new-conversation reload effect (which only fires when a
    // send creates a fresh conversation).
    const user = userEvent.setup()
    await renderShell({ convId: "conv-1" })
    const textarea = await screen.findByPlaceholderText(/Message SandCastles/i)
    await user.type(textarea, "What is the weather?")
    // Send button (last button, has Send icon). Use title.
    const sendBtn = screen.getByTitle("Send message")
    await user.click(sendBtn)

    await waitFor(() => expect(sendMessageMock).toHaveBeenCalled())
    const [text, opts] = sendMessageMock.mock.calls[0]
    expect(text).toBe("What is the weather?")
    expect(opts).toMatchObject({ assistant: "auto", model: "auto", conversationId: "conv-1" })

    // Optimistic user bubble + streamed assistant reply both appear.
    expect(await screen.findByText("What is the weather?")).toBeInTheDocument()
    const markdowns = await screen.findAllByTestId("markdown")
    expect(markdowns.some((m) => m.textContent?.includes("Streamed assistant reply"))).toBe(true)
  })

  it("submits on Enter (without shift)", async () => {
    const user = userEvent.setup()
    await renderShell()
    const textarea = await screen.findByPlaceholderText(/Message SandCastles/i)
    await user.type(textarea, "enter submit{Enter}")
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalled())
    expect(sendMessageMock.mock.calls[0][0]).toBe("enter submit")
  })

  it("renders an error bubble when the send fails", async () => {
    sendMessageMock.mockRejectedValue(new Error("backend boom"))
    const user = userEvent.setup()
    await renderShell({ convId: "conv-1" })
    await screen.findByText("Hello there")
    const textarea = screen.getByPlaceholderText(/Message SandCastles/i)
    await user.type(textarea, "trigger failure{Enter}")
    // The assistant error bubble routes through the (stubbed) markdown
    // renderer; assert at least one carries the error text.
    await waitFor(() => {
      const md = screen.getAllByTestId("markdown")
      expect(md.some((m) => m.textContent?.includes("Error: backend boom"))).toBe(true)
    })
  })
})

describe("ChatShell - model + assistant selectors", () => {
  it("changing the model selector updates the subsequent send payload", async () => {
    const user = userEvent.setup()
    await renderShell()
    // Open model selector (trigger shows "Auto").
    const modelTrigger = await screen.findByText("Auto")
    await user.click(modelTrigger)
    // Pick the favorited model from the dropdown.
    const pick = await screen.findByText("claude-sonnet")
    await user.click(pick)

    const textarea = screen.getByPlaceholderText(/Message SandCastles/i)
    await user.type(textarea, "with a model{Enter}")
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalled())
    expect(sendMessageMock.mock.calls[0][1]).toMatchObject({ model: "claude-sonnet" })
  })

  it("changing the assistant selector updates the subsequent send payload", async () => {
    const user = userEvent.setup()
    await renderShell()
    // Open the assistant button (title "Assistant: Auto").
    await user.click(screen.getByTitle("Assistant: Auto"))
    // Select the "None" built-in mode.
    await user.click(await screen.findByText("None"))

    const textarea = screen.getByPlaceholderText(/Message SandCastles/i)
    await user.type(textarea, "raw mode{Enter}")
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalled())
    expect(sendMessageMock.mock.calls[0][1]).toMatchObject({ assistant: "none" })
  })
})

describe("ChatShell - conversation switching", () => {
  it("selecting a sidebar conversation loads its messages", async () => {
    const user = userEvent.setup()
    await renderShell()
    const row = await screen.findByText("First chat")
    await user.click(row)
    await waitFor(() => expect(loadConversationMessagesMock).toHaveBeenCalledWith("conv-1"))
    expect(await screen.findByText("Hello there")).toBeInTheDocument()
  })

  it("New Chat resets to the empty state", async () => {
    const user = userEvent.setup()
    await renderShell({ convId: "conv-1" })
    await screen.findByText("Hello there")
    await user.click(screen.getByRole("button", { name: /New Chat/i }))
    expect(await screen.findByText(/What can I help you with today\?/i)).toBeInTheDocument()
  })
})

describe("ChatShell - attachments", () => {
  it("the attachment tray reflects pending upload items", async () => {
    uploadsStub = makeUploadsStub({
      items: [{ status: "ready", file: { id: "f1", original_filename: "a.png", mime_type: "image/png", size_bytes: 10, status: "ready" } }],
      readyIds: ["f1"],
    })
    await renderShell()
    expect(await screen.findByTestId("attachment-tray")).toHaveTextContent("tray:1")
  })

  it("includes ready attachment ids in the send payload", async () => {
    uploadsStub = makeUploadsStub({
      items: [{ status: "ready", file: { id: "file-xyz", original_filename: "a.png", mime_type: "image/png", size_bytes: 10, status: "ready" } }],
      readyIds: ["file-xyz"],
    })
    const user = userEvent.setup()
    await renderShell()
    const textarea = await screen.findByPlaceholderText(/Message SandCastles/i)
    await user.type(textarea, "with attachment{Enter}")
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalled())
    expect(sendMessageMock.mock.calls[0][1]).toMatchObject({ attachmentIds: ["file-xyz"] })
    expect(uploadsStub.clear).toHaveBeenCalled()
  })

  it("blocks sending while uploads are still in flight", async () => {
    uploadsStub = makeUploadsStub({
      items: [{ status: "uploading" }],
      allReady: false,
    })
    const user = userEvent.setup()
    await renderShell()
    const textarea = await screen.findByPlaceholderText(/Message SandCastles/i)
    await user.type(textarea, "too soon{Enter}")
    // doSend bails before dispatching.
    await new Promise((r) => setTimeout(r, 20))
    expect(sendMessageMock).not.toHaveBeenCalled()
  })
})

describe("ChatShell - canvas + image-gen toggles", () => {
  it("auto-opens the canvas panel on an auto-open artifact and closes it", async () => {
    apiOverrides = {
      "/v1/conversations/conv-1/artifacts": {
        artifacts: [{ id: "art-1", message_id: null, title: "Doc", artifact_type: "document", file_path: null, source_file_path: null, auto_open_preference: "auto", updated_at: "2026-01-01T00:00:00Z" }],
      },
    }
    const user = userEvent.setup()
    await renderShell({ convId: "conv-1" })
    const panel = await screen.findByTestId("canvas-panel")
    expect(panel).toHaveTextContent("canvas:art-1")
    await user.click(screen.getByTestId("canvas-close"))
    await waitFor(() => expect(screen.queryByTestId("canvas-panel")).not.toBeInTheDocument())
  })

  it("opens the image-gen dialog from the plus menu and closes it", async () => {
    const user = userEvent.setup()
    await renderShell()
    await user.click(screen.getByTestId("plus-menu"))
    expect(await screen.findByTestId("image-gen-dialog")).toBeInTheDocument()
    await user.click(screen.getByTestId("image-gen-close"))
    await waitFor(() => expect(screen.queryByTestId("image-gen-dialog")).not.toBeInTheDocument())
  })
})

describe("ChatShell - MCP + project + connections menus", () => {
  it("opens the MCP popover", async () => {
    const user = userEvent.setup()
    await renderShell()
    await user.click(screen.getByTitle("MCP Servers"))
    expect(await screen.findByText(/Manage MCP servers/i)).toBeInTheDocument()
  })

  it("opens the project popover and lists projects", async () => {
    const user = userEvent.setup()
    await renderShell()
    await user.click(screen.getByTitle("Select project"))
    // "None" option + the Alpha project + Manage link.
    expect(await screen.findByText(/Manage projects/i)).toBeInTheDocument()
    const dropdownAlpha = screen.getAllByText("Alpha")
    expect(dropdownAlpha.length).toBeGreaterThan(0)
  })

  it("opens the connections popover", async () => {
    const user = userEvent.setup()
    await renderShell()
    await user.click(screen.getByTitle("Connections"))
    expect(await screen.findByText(/No connections configured/i)).toBeInTheDocument()
  })
})

describe("ChatShell - websocket-driven workstation availability", () => {
  it("captures the WS handler and reacts to a workstation_availability event", async () => {
    const user = userEvent.setup()
    await renderShell()
    expect(wsHandler).toBeTruthy()

    // Turn on Private mode so the offline banner can show.
    await user.click(screen.getByRole("button", { name: /Standard/i }))
    // Drive the WS event → UNAVAILABLE.
    await act(async () => {
      wsHandler!({ type: "workstation_availability", task_id: "t", data: { to: "UNAVAILABLE" }, timestamp: "" })
    })
    expect(await screen.findByText(/Workstation is offline/i)).toBeInTheDocument()
  })
})

describe("ChatShell - context health + fork", () => {
  it("renders the health ring and forks with summary on demand", async () => {
    apiOverrides = {
      "/v1/conversations/conv-1/context-health": {
        context_health: { state: "red", tokensUsed: 9000, contextWindow: 10000, percentUsed: 90, thresholds: { green: 50, yellow: 70, red: 85 } },
        model: "claude-sonnet",
      },
      "/v1/conversations/conv-1/fork-with-summary": { conversation_id: "conv-forked", title: "Forked" },
    }
    const user = userEvent.setup()
    await renderShell({ convId: "conv-1" })
    const ring = await screen.findByTestId("context-health-ring")
    await user.click(ring)
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/conversations/conv-1/fork-with-summary", expect.objectContaining({ method: "POST" })),
    )
  })
})

describe("ChatShell - slash commands", () => {
  it("/help injects a local help message without calling the backend chat", async () => {
    const user = userEvent.setup()
    await renderShell()
    const textarea = await screen.findByPlaceholderText(/Message SandCastles/i)
    await user.type(textarea, "/help")
    // The slash menu surfaces a clickable "/help" command; selecting it
    // injects a local help message (no backend chat call). Clicking the
    // menu item is deterministic (no Enter/showSlash timing race).
    const helpItem = await screen.findByText("Show available commands")
    await user.click(helpItem)
    // The injected help block is routed through the (stubbed) markdown renderer.
    await waitFor(() => {
      const md = screen.getAllByTestId("markdown")
      expect(md.some((m) => m.textContent?.includes("Show available commands"))).toBe(true)
    })
    expect(sendMessageMock).not.toHaveBeenCalled()
  })

  it("/status sends a canned status prompt through the chat API", async () => {
    const user = userEvent.setup()
    await renderShell()
    const textarea = await screen.findByPlaceholderText(/Message SandCastles/i)
    await user.type(textarea, "/status{Enter}")
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalled())
    expect(sendMessageMock.mock.calls[0][0]).toMatch(/system status/i)
  })

  it("/insights renders an inline report from /v1/insights", async () => {
    apiOverrides = {
      "/v1/insights": {
        days: 7, window_start: "", generated_at: "",
        query_latency_ms: {},
        cost_summary: { total_cost_usd: 1.23, total_calls: 4, by_provider: [], by_model: [] },
        token_usage: { input_tokens: 100, output_tokens: 50, ratio_output_over_input: 0.5 },
        top_conversations_by_cost: [], top_conversations_by_activity: [], cost_by_day: [],
        notes: [], deferred_sections: [],
      },
    }
    const user = userEvent.setup()
    await renderShell()
    const textarea = await screen.findByPlaceholderText(/Message SandCastles/i)
    await user.type(textarea, "/insights{Enter}")
    const markdowns = await screen.findAllByTestId("markdown")
    expect(markdowns.some((m) => m.textContent?.includes("Insights"))).toBe(true)
  })
})

describe("ChatShell - Flow review path", () => {
  it("enabling Flow routes a send through the review bubble before dispatch", async () => {
    const user = userEvent.setup()
    await renderShell()
    // Toggle Flow on.
    await user.click(screen.getByRole("button", { name: /Flow/i }))
    const textarea = screen.getByPlaceholderText(/Message SandCastles/i)
    await user.type(textarea, "please refine me{Enter}")

    // Refinement runs, then the review bubble appears - NOT a direct send yet.
    await waitFor(() => expect(refineWithFlowMock).toHaveBeenCalledWith("please refine me"))
    expect(await screen.findByText(/review before sending/i)).toBeInTheDocument()
    expect(sendMessageMock).not.toHaveBeenCalled()

    // Confirm & send the refined prompt.
    await user.click(screen.getByRole("button", { name: /Send refined/i }))
    await waitFor(() => expect(sendMessageMock).toHaveBeenCalled())
    expect(sendMessageMock.mock.calls[0][0]).toBe("refined!")
  })
})

describe("ChatShell - assistant message actions", () => {
  it("copies an assistant message to the clipboard", async () => {
    const user = userEvent.setup()
    // userEvent.setup() installs its own clipboard stub, so re-spy AFTER it
    // to capture the shell's navigator.clipboard.writeText call.
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    await renderShell({ convId: "conv-1" })
    await screen.findByText("Hello there")
    const copyBtn = (await screen.findAllByTitle("Copy"))[0]
    await user.click(copyBtn)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Hi! How can I help?"))
  })

  it("branches from an assistant message via POST /branch and opens a new tab", async () => {
    apiOverrides = { "/v1/conversations/conv-1/branch": { conversation_id: "conv-branch" } }
    const user = userEvent.setup()
    await renderShell({ convId: "conv-1" })
    await screen.findByText("Hello there")
    const branchBtn = (await screen.findAllByTitle("Branch from here"))[0]
    await user.click(branchBtn)
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/conversations/conv-1/branch", expect.objectContaining({ method: "POST" })),
    )
    expect(window.open).toHaveBeenCalled()
  })
})

describe("ChatShell - voice readback", () => {
  it("passes the mic transcript into the composer input", async () => {
    await renderShell()
    expect(micProps.onTranscript).toBeTruthy()
    await act(async () => {
      micProps.onTranscript!("spoken words", true)
    })
    expect(await screen.findByDisplayValue("spoken words")).toBeInTheDocument()
  })
})
