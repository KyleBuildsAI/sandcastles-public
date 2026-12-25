/**
 * MeetingRecorder - record/pause/stop UI + manual transcript editor coverage.
 *
 * MeetingRecorder is a plain React component (no router / no react-query of its
 * own). It collaborates with three seams we drive in tests:
 *   - `../../lib/api` apiFetch → mocked. This same module backs the real
 *     useArtifactAutosave hook, so a PATCH-aware mock lets autosave run for real
 *     (markDirty/saveNow), and routes /v1/chat and /v1/transcribe per test.
 *   - Recording uses the browser MediaRecorder + getUserMedia + URL object-URL
 *     APIs which jsdom does not ship. We install a fake MediaRecorder that
 *     records each instance so a test can grab it and fire ondataavailable /
 *     onstop by hand from inside act(); getUserMedia resolves a fake MediaStream
 *     with getTracks(); URL.createObjectURL / revokeObjectURL are stubbed.
 *   - Audio upload calls global fetch directly (not apiFetch) → stubbed, and
 *     Blob.prototype.arrayBuffer is polyfilled for jsdom.
 *
 * Branch surface exercised: idle→recording→paused→recording→stopped controls;
 * permission-denied error path; pause/resume/stop no-ops without a recorder;
 * audio playback row + download + upload (no-project guard, upload failure,
 * upload success writing audio_path); AI generate notes/summary/actions
 * (empty-transcript guard, JSON action-items parse, fence-stripping, newline
 * fallback, apiFetch error); auto-transcribe (text result, error+hint, error
 * without hint); the manual transcript/notes/summary Field editors; the
 * ActionItems add/edit/remove/Enter-key sub-component; title edit; SaveBadge
 * states via the real autosave hook; the artifact-id reset effect.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). The test
 * lives in src/chat/canvas/__tests__/, so the component is "../MeetingRecorder",
 * the Artifact type "../../CanvasSidePanel", and lib gains one extra "../"
 * → "../../../lib/api".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { Artifact } from "../../CanvasSidePanel"

// ── apiFetch seam (also backs useArtifactAutosave) ───────────────────────────
vi.mock("../../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../../lib/api"
import { MeetingRecorder } from "../MeetingRecorder"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fake MediaRecorder ───────────────────────────────────────────────────────
//
// Records every constructed recorder so a test can grab the latest instance,
// inspect its constructor args, drive ondataavailable/onstop, and assert the
// start/stop/pause/resume calls. `state` is mutated by start/stop so the
// component's `mr.state !== "inactive"` guard sees realistic values.

interface FakeRecorder {
  stream: { getTracks: () => Array<{ stop: Mock }> }
  options?: { mimeType?: string }
  mimeType: string
  state: string
  start: Mock
  stop: Mock
  pause: Mock
  resume: Mock
  ondataavailable: ((e: { data: { size: number } }) => void) | null
  onstop: (() => void) | null
}

let recorders: FakeRecorder[] = []
let isTypeSupportedReturn = true

function installMediaRecorder(): void {
  const ctor = vi.fn(function (
    this: FakeRecorder,
    stream: FakeRecorder["stream"],
    options?: { mimeType?: string },
  ) {
    this.stream = stream
    this.options = options
    this.mimeType = options?.mimeType || "audio/webm"
    this.state = "inactive"
    this.start = vi.fn((..._a: unknown[]) => { this.state = "recording" })
    this.stop = vi.fn(() => { this.state = "inactive" })
    this.pause = vi.fn(() => { this.state = "paused" })
    this.resume = vi.fn(() => { this.state = "recording" })
    this.ondataavailable = null
    this.onstop = null
    recorders.push(this)
  }) as unknown as typeof MediaRecorder & { isTypeSupported: Mock }
  ;(ctor as unknown as { isTypeSupported: Mock }).isTypeSupported = vi.fn(
    () => isTypeSupportedReturn,
  )
  vi.stubGlobal("MediaRecorder", ctor)
}

function latestRecorder(): FakeRecorder {
  if (recorders.length === 0) throw new Error("no MediaRecorder was constructed")
  return recorders[recorders.length - 1]
}

// ── getUserMedia / MediaStream ───────────────────────────────────────────────

let trackStop: Mock
let getUserMediaImpl: () => Promise<unknown>

function installMediaDevices(): void {
  trackStop = vi.fn()
  getUserMediaImpl = vi.fn(async () => ({
    getTracks: () => [{ stop: trackStop }],
  }))
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: (...args: unknown[]) => getUserMediaImpl(...(args as [])) },
  })
}

// ── URL object-URL + Blob.arrayBuffer stubs ──────────────────────────────────

let createObjectURL: Mock
let revokeObjectURL: Mock

function installUrlStubs(): void {
  createObjectURL = vi.fn(() => "blob:meeting-mock-url")
  revokeObjectURL = vi.fn()
  // Define the object-URL statics directly on the real URL constructor so the
  // URL class (used elsewhere) keeps working and the methods survive cleanup.
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: createObjectURL,
  })
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: revokeObjectURL,
  })
  // jsdom Blob has no arrayBuffer in this runtime path the component relies on.
  if (!Blob.prototype.arrayBuffer) {
    Blob.prototype.arrayBuffer = function () {
      return Promise.resolve(new ArrayBuffer(8))
    }
  }
}

// ── global fetch stub (uploadAudio uses raw fetch, not apiFetch) ──────────────

let fetchMock: Mock

function installFetch(): void {
  fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ file_path: "canvas/meetings/audio/x.webm", size: 1234 }),
    text: async () => "",
  }))
  vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch)
}

// ── Artifact fixture ─────────────────────────────────────────────────────────

function artifact(over: Partial<Artifact> = {}): Artifact {
  return {
    id: "art-1",
    conversation_id: "c-1",
    message_id: null,
    project_id: null,
    parent_folder_id: null,
    title: "Standup Notes",
    file_path: null,
    content: null,
    structured_data: {},
    source_file_path: null,
    artifact_type: "meeting",
    mime_type: null,
    renderer_type: "meeting",
    file_extension: null,
    export_paths: {},
    is_previewable: true,
    is_editable: true,
    auto_open_preference: "auto",
    is_saved_to_chat: true,
    is_saved_to_project: false,
    autosave_enabled: true,
    last_saved_at: null,
    status: "ready",
    error_message: null,
    version: 1,
    parent_artifact_id: null,
    version_note: null,
    created_by: "alex",
    created_at: "2026-05-01T00:00:00.000Z",
    updated_at: "2026-05-01T00:00:00.000Z",
    ...over,
  }
}

// ── Test lifecycle ───────────────────────────────────────────────────────────

beforeEach(() => {
  recorders = []
  isTypeSupportedReturn = true
  apiFetchMock.mockReset()
  apiFetchMock.mockResolvedValue({}) // default: autosave PATCH resolves
  installMediaRecorder()
  installMediaDevices()
  installUrlStubs()
  installFetch()
  localStorage.clear()
  vi.useFakeTimers({ shouldAdvanceTime: true })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

/** Click helper bound to the fake-timer-aware userEvent setup. */
function setupUser() {
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
}

// Drive the full record → stop flow, leaving the component in "stopped" with a
// playable/uploadable audio blob. Returns the recorder used.
async function recordAndStop() {
  const user = setupUser()
  await user.click(screen.getByRole("button", { name: /^Record$/ }))
  await screen.findByRole("button", { name: /Stop/ })
  const mr = latestRecorder()
  // feed a chunk so chunksRef is non-empty (size>0 branch)
  act(() => {
    mr.ondataavailable?.({ data: { size: 10 } as unknown as Blob } as never)
    // also exercise the size===0 skip branch
    mr.ondataavailable?.({ data: { size: 0 } as unknown as Blob } as never)
  })
  await user.click(screen.getByRole("button", { name: /Stop/ }))
  // onstop builds the blob + object URL + sets audioBlob/audioUrl
  act(() => {
    mr.onstop?.()
  })
  return { user, mr }
}

// ── Static render ────────────────────────────────────────────────────────────

describe("MeetingRecorder - initial render", () => {
  it("renders the title, Record button, Save badge, AI helpers and editable fields", () => {
    render(<MeetingRecorder artifact={artifact()} />)

    expect(screen.getByPlaceholderText("Untitled Meeting")).toHaveValue("Standup Notes")
    expect(screen.getByRole("button", { name: /^Record$/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Auto-transcribe/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Generate notes/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Generate summary/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Action items/ })).toBeInTheDocument()
    // idle timer shows 00:00
    expect(screen.getByText("00:00")).toBeInTheDocument()
    // Field labels
    expect(screen.getByText("Transcript")).toBeInTheDocument()
    expect(screen.getByText("Notes")).toBeInTheDocument()
    expect(screen.getByText("Summary")).toBeInTheDocument()
  })

  it("hydrates fields and action items from artifact.structured_data and shows saved audio path", () => {
    render(
      <MeetingRecorder
        artifact={artifact({
          structured_data: {
            transcript: "hello world",
            notes: "n1",
            summary: "s1",
            action_items: ["do x", "do y"],
            duration_s: 65,
            audio_path: "canvas/meetings/audio/saved.webm",
            audio_mime: "audio/webm",
            recorded_at: "2026-05-01T00:00:00.000Z",
          },
        })}
      />,
    )

    expect(screen.getByDisplayValue("hello world")).toBeInTheDocument()
    expect(screen.getByDisplayValue("n1")).toBeInTheDocument()
    expect(screen.getByDisplayValue("s1")).toBeInTheDocument()
    expect(screen.getByDisplayValue("do x")).toBeInTheDocument()
    expect(screen.getByDisplayValue("do y")).toBeInTheDocument()
    expect(screen.getByText(/Saved: canvas\/meetings\/audio\/saved\.webm/)).toBeInTheDocument()
  })

  it("coerces malformed structured_data into safe defaults (readMeeting fallbacks)", () => {
    render(
      <MeetingRecorder
        artifact={artifact({
          structured_data: {
            transcript: 123,
            notes: null,
            summary: undefined,
            action_items: "not-an-array",
            duration_s: "nope",
            audio_path: 42,
          },
        })}
      />,
    )
    // transcript textarea is empty (number coerced to "")
    const transcript = screen.getByPlaceholderText(/Paste the meeting transcript/)
    expect(transcript).toHaveValue("")
    // no "Saved:" line because audio_path was not a string
    expect(screen.queryByText(/^Saved:/)).not.toBeInTheDocument()
  })
})

// ── Recording lifecycle ──────────────────────────────────────────────────────

describe("MeetingRecorder - recording lifecycle", () => {
  it("starts recording: requests mic, picks a supported mime, starts MediaRecorder, shows Pause/Stop", async () => {
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)

    await user.click(screen.getByRole("button", { name: /^Record$/ }))

    expect(getUserMediaImpl).toHaveBeenCalled()
    const mr = latestRecorder()
    // pickAudioMime returns the first supported candidate
    expect(mr.options?.mimeType).toBe("audio/webm;codecs=opus")
    expect(mr.start).toHaveBeenCalledWith(1000)

    expect(screen.getByRole("button", { name: /Pause/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Stop/ })).toBeInTheDocument()
    expect(screen.getByText("recording")).toBeInTheDocument()
    // Record button is gone while recording
    expect(screen.queryByRole("button", { name: /^Record$/ })).not.toBeInTheDocument()
  })

  it("falls back to an empty mime string when no candidate is supported", async () => {
    isTypeSupportedReturn = false
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    await user.click(screen.getByRole("button", { name: /^Record$/ }))
    expect(latestRecorder().options?.mimeType).toBe("")
  })

  it("ticks the elapsed timer while recording", async () => {
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    await user.click(screen.getByRole("button", { name: /^Record$/ }))

    // advance ~2s of wall clock; the 250ms interval recomputes from Date.now
    act(() => { vi.advanceTimersByTime(2100) })
    await waitFor(() => {
      expect(screen.getByText(/00:0[12]/)).toBeInTheDocument()
    })
  })

  it("pause then resume toggles the controls and keeps the recorder", async () => {
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    await user.click(screen.getByRole("button", { name: /^Record$/ }))
    const mr = latestRecorder()

    await user.click(screen.getByRole("button", { name: /Pause/ }))
    expect(mr.pause).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("button", { name: /Resume/ })).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Resume/ }))
    expect(mr.resume).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("button", { name: /Pause/ })).toBeInTheDocument()
  })

  it("stop builds the audio blob, exposes the playback row + download + upload, and records duration", async () => {
    render(<MeetingRecorder artifact={artifact()} />)
    const { mr } = await recordAndStop()

    expect(mr.stop).toHaveBeenCalled()
    expect(trackStop).toHaveBeenCalled() // stream tracks stopped in onstop
    expect(createObjectURL).toHaveBeenCalledTimes(1)

    // playback <audio> + download anchor + Upload button
    const audioEl = document.querySelector("audio") as HTMLAudioElement
    expect(audioEl).toBeTruthy()
    expect(audioEl.getAttribute("src")).toBe("blob:meeting-mock-url")
    const download = document.querySelector("a[download]") as HTMLAnchorElement
    expect(download).toBeTruthy()
    expect(screen.getByRole("button", { name: /Upload/ })).toBeInTheDocument()

    // after stop, the Record button reads "Record again"
    expect(screen.getByRole("button", { name: /Record again/ })).toBeInTheDocument()
  })

  it("surfaces a permission-denied error when getUserMedia rejects", async () => {
    getUserMediaImpl = vi.fn(async () => { throw new Error("Permission denied") })
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)

    await user.click(screen.getByRole("button", { name: /^Record$/ }))

    expect(await screen.findByText("Permission denied")).toBeInTheDocument()
    // stays idle - no Pause/Stop appeared
    expect(screen.queryByRole("button", { name: /Pause/ })).not.toBeInTheDocument()
  })

  it("uses the generic fallback message when getUserMedia rejects with a non-Error", async () => {
    getUserMediaImpl = vi.fn(async () => { throw "nope" })
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    await user.click(screen.getByRole("button", { name: /^Record$/ }))
    expect(await screen.findByText("Microphone access denied")).toBeInTheDocument()
  })

  it("does not stop a recorder that is already inactive on the stop click", async () => {
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    await user.click(screen.getByRole("button", { name: /^Record$/ }))
    const mr = latestRecorder()
    // force the recorder to look already-stopped
    mr.state = "inactive"
    mr.stop.mockClear()
    await user.click(screen.getByRole("button", { name: /Stop/ }))
    // guard `mr.state !== "inactive"` short-circuits → stop() not called again
    expect(mr.stop).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: /Record again/ })).toBeInTheDocument()
  })
})

// ── Audio upload ─────────────────────────────────────────────────────────────

describe("MeetingRecorder - audio upload", () => {
  it("disables the Upload button and shows the save-first tooltip when there is no project_id", async () => {
    render(<MeetingRecorder artifact={artifact({ project_id: null })} />)
    await recordAndStop()

    const uploadBtn = screen.getByRole("button", { name: /Upload/ })
    // disabled because no project_id - covers the disabled + title-tooltip branch
    expect(uploadBtn).toBeDisabled()
    expect(uploadBtn).toHaveAttribute("title", "Save to a project first to upload audio")
    // the no-project guard inside uploadAudio is defensive (button is disabled),
    // so the early-return never runs from the UI; fetch must not be called.
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("uploads the audio blob and records the returned file path on success", async () => {
    render(<MeetingRecorder artifact={artifact({ project_id: "proj-9" })} />)
    const { user } = await recordAndStop()

    await user.click(screen.getByRole("button", { name: /Upload/ }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("/v1/artifacts/art-1/audio")
    expect(init.method).toBe("POST")
    expect(init.credentials).toBe("include")

    expect(
      await screen.findByText(/Saved: canvas\/meetings\/audio\/x\.webm/),
    ).toBeInTheDocument()
  })

  it("surfaces an upload error when the server responds non-ok", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => "boom",
      json: async () => ({}),
    })
    render(<MeetingRecorder artifact={artifact({ project_id: "proj-9" })} />)
    const { user } = await recordAndStop()

    await user.click(screen.getByRole("button", { name: /Upload/ }))
    expect(await screen.findByText(/Upload failed: 500 boom/)).toBeInTheDocument()
  })
})

// ── AI generate (notes / summary / actions) ──────────────────────────────────

describe("MeetingRecorder - generate notes/summary/actions", () => {
  function withTranscript() {
    return artifact({ structured_data: { transcript: "we agreed to ship friday" } })
  }

  it("guards Generate when the transcript is empty", async () => {
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact({ structured_data: {} })} />)
    await user.click(screen.getByRole("button", { name: /Generate notes/ }))
    expect(await screen.findByText("Add a transcript first.")).toBeInTheDocument()
    // /v1/chat never called (only autosave PATCHes, if any)
    expect(apiFetchMock.mock.calls.some((c) => c[0] === "/v1/chat")).toBe(false)
  })

  it("generates notes and writes them into the Notes field", async () => {
    apiFetchMock.mockImplementation((path: string) => {
      if (path === "/v1/chat") return Promise.resolve({ message: "  - decision A\n- decision B  " })
      return Promise.resolve({})
    })
    const user = setupUser()
    render(<MeetingRecorder artifact={withTranscript()} />)

    await user.click(screen.getByRole("button", { name: /Generate notes/ }))
    const notes = screen.getByPlaceholderText("Meeting notes…") as HTMLTextAreaElement
    await waitFor(() =>
      expect(notes.value).toBe("- decision A\n- decision B"),
    )
    // the /v1/chat payload includes the prompt + transcript
    const chatCall = apiFetchMock.mock.calls.find((c) => c[0] === "/v1/chat")!
    expect(chatCall[1].method).toBe("POST")
    expect(JSON.parse(chatCall[1].body).message).toContain("we agreed to ship friday")
  })

  it("generates a summary into the Summary field", async () => {
    apiFetchMock.mockImplementation((path: string) =>
      path === "/v1/chat" ? Promise.resolve({ message: "Short summary." }) : Promise.resolve({}),
    )
    const user = setupUser()
    render(<MeetingRecorder artifact={withTranscript()} />)
    await user.click(screen.getByRole("button", { name: /Generate summary/ }))
    await waitFor(() => expect(screen.getByDisplayValue("Short summary.")).toBeInTheDocument())
  })

  it("parses action items from a JSON array reply", async () => {
    apiFetchMock.mockImplementation((path: string) =>
      path === "/v1/chat"
        ? Promise.resolve({ message: '["email the team", "book the room"]' })
        : Promise.resolve({}),
    )
    const user = setupUser()
    render(<MeetingRecorder artifact={withTranscript()} />)
    await user.click(screen.getByRole("button", { name: /Action items/ }))
    await waitFor(() => {
      expect(screen.getByDisplayValue("email the team")).toBeInTheDocument()
      expect(screen.getByDisplayValue("book the room")).toBeInTheDocument()
    })
  })

  it("strips ```json fences before parsing the action-items array", async () => {
    apiFetchMock.mockImplementation((path: string) =>
      path === "/v1/chat"
        ? Promise.resolve({ message: '```json\n["fenced action"]\n```' })
        : Promise.resolve({}),
    )
    const user = setupUser()
    render(<MeetingRecorder artifact={withTranscript()} />)
    await user.click(screen.getByRole("button", { name: /Action items/ }))
    await waitFor(() => expect(screen.getByDisplayValue("fenced action")).toBeInTheDocument())
  })

  it("falls back to newline/bullet splitting when the reply is not JSON", async () => {
    apiFetchMock.mockImplementation((path: string) =>
      path === "/v1/chat"
        ? Promise.resolve({ message: "- first item\n2. second item\n\n* third" })
        : Promise.resolve({}),
    )
    const user = setupUser()
    render(<MeetingRecorder artifact={withTranscript()} />)
    await user.click(screen.getByRole("button", { name: /Action items/ }))
    await waitFor(() => {
      expect(screen.getByDisplayValue("first item")).toBeInTheDocument()
      expect(screen.getByDisplayValue("second item")).toBeInTheDocument()
      expect(screen.getByDisplayValue("third")).toBeInTheDocument()
    })
  })

  it("handles a non-array JSON reply by falling through to line splitting", async () => {
    apiFetchMock.mockImplementation((path: string) =>
      path === "/v1/chat"
        ? Promise.resolve({ message: '{"not":"an array"}' })
        : Promise.resolve({}),
    )
    const user = setupUser()
    render(<MeetingRecorder artifact={withTranscript()} />)
    await user.click(screen.getByRole("button", { name: /Action items/ }))
    // parsed but not an array → items stays [], nothing crashes
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Action items/ })).toBeEnabled(),
    )
    expect(screen.queryByDisplayValue('{"not":"an array"}')).not.toBeInTheDocument()
  })

  it("defaults a missing reply.message to an empty string", async () => {
    apiFetchMock.mockImplementation((path: string) =>
      path === "/v1/chat" ? Promise.resolve({}) : Promise.resolve({}),
    )
    const user = setupUser()
    render(<MeetingRecorder artifact={withTranscript()} />)
    await user.click(screen.getByRole("button", { name: /Generate notes/ }))
    // notes becomes "" - button re-enables without throwing
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Generate notes/ })).toBeEnabled(),
    )
  })

  it("surfaces an error when /v1/chat rejects", async () => {
    apiFetchMock.mockImplementation((path: string) =>
      path === "/v1/chat"
        ? Promise.reject(new Error("chat down"))
        : Promise.resolve({}),
    )
    const user = setupUser()
    render(<MeetingRecorder artifact={withTranscript()} />)
    await user.click(screen.getByRole("button", { name: /Generate summary/ }))
    expect(await screen.findByText("chat down")).toBeInTheDocument()
  })

  it("shows the in-flight Generating… label and disables sibling AI buttons", async () => {
    let resolveChat: (v: { message: string }) => void = () => {}
    apiFetchMock.mockImplementation((path: string) => {
      if (path === "/v1/chat") return new Promise((res) => { resolveChat = res })
      return Promise.resolve({})
    })
    const user = setupUser()
    render(<MeetingRecorder artifact={withTranscript()} />)

    await user.click(screen.getByRole("button", { name: /Generate notes/ }))
    // in-flight: label flips and other AI buttons disable
    expect(await screen.findByRole("button", { name: /Generating…/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Auto-transcribe/ })).toBeDisabled()

    await act(async () => { resolveChat({ message: "done notes" }) })
    await waitFor(() => expect(screen.getByDisplayValue("done notes")).toBeInTheDocument())
  })
})

// ── Auto-transcribe ──────────────────────────────────────────────────────────

describe("MeetingRecorder - auto-transcribe", () => {
  it("writes the transcript when the adapter returns text", async () => {
    apiFetchMock.mockImplementation((path: string) =>
      path === "/v1/transcribe"
        ? Promise.resolve({ text: "transcribed words" })
        : Promise.resolve({}),
    )
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    await user.click(screen.getByRole("button", { name: /Auto-transcribe/ }))
    await waitFor(() =>
      expect(screen.getByDisplayValue("transcribed words")).toBeInTheDocument(),
    )
  })

  it("surfaces error + hint when the adapter returns 'not configured'", async () => {
    apiFetchMock.mockImplementation((path: string) =>
      path === "/v1/transcribe"
        ? Promise.resolve({ error: "not configured", hint: "set WHISPER_URL" })
        : Promise.resolve({}),
    )
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    await user.click(screen.getByRole("button", { name: /Auto-transcribe/ }))
    expect(
      await screen.findByText("not configured - set WHISPER_URL"),
    ).toBeInTheDocument()
  })

  it("surfaces the bare error when there is no hint", async () => {
    apiFetchMock.mockImplementation((path: string) =>
      path === "/v1/transcribe"
        ? Promise.resolve({ error: "no audio" })
        : Promise.resolve({}),
    )
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    await user.click(screen.getByRole("button", { name: /Auto-transcribe/ }))
    expect(await screen.findByText("no audio")).toBeInTheDocument()
  })

  it("maps a rejected /v1/transcribe call into the inline error via .catch", async () => {
    apiFetchMock.mockImplementation((path: string) =>
      path === "/v1/transcribe"
        ? Promise.reject(new Error("transcribe boom"))
        : Promise.resolve({}),
    )
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    await user.click(screen.getByRole("button", { name: /Auto-transcribe/ }))
    expect(await screen.findByText("transcribe boom")).toBeInTheDocument()
  })
})

// ── Manual editors: Field + ActionItems ──────────────────────────────────────

describe("MeetingRecorder - manual fields", () => {
  it("edits the title and marks the autosave dirty", async () => {
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    const title = screen.getByPlaceholderText("Untitled Meeting")
    await user.clear(title)
    await user.type(title, "Q3 Planning")
    expect(title).toHaveValue("Q3 Planning")
    // typing marks dirty → SaveBadge shows "Unsaved changes" before debounce
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument()
  })

  it("edits the transcript textarea", async () => {
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    const ta = screen.getByPlaceholderText(/Paste the meeting transcript/)
    await user.type(ta, "line one")
    expect(ta).toHaveValue("line one")
  })

  it("adds an action item with the Add button and clears the draft", async () => {
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    const draft = screen.getByPlaceholderText("Add action item…")
    await user.type(draft, "ship it")
    await user.click(screen.getByRole("button", { name: "Add" }))

    expect(screen.getByDisplayValue("ship it")).toBeInTheDocument()
    expect(draft).toHaveValue("")
  })

  it("adds an action item by pressing Enter", async () => {
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    const draft = screen.getByPlaceholderText("Add action item…")
    await user.type(draft, "call vendor{Enter}")
    expect(screen.getByDisplayValue("call vendor")).toBeInTheDocument()
    expect(draft).toHaveValue("")
  })

  it("ignores whitespace-only drafts on both Add and Enter", async () => {
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    const draft = screen.getByPlaceholderText("Add action item…")
    await user.type(draft, "   ")
    await user.click(screen.getByRole("button", { name: "Add" }))
    // still only the draft input + nothing added; no list item input appeared
    const inputs = screen.getAllByRole("textbox")
    // title + transcript + notes + summary + draft = 5 textboxes, no item rows
    expect(inputs.length).toBe(5)

    await user.type(draft, "{Enter}")
    expect(screen.getAllByRole("textbox").length).toBe(5)
  })

  it("edits and removes an existing action item", async () => {
    const user = setupUser()
    render(
      <MeetingRecorder
        artifact={artifact({ structured_data: { action_items: ["alpha", "beta"] } })}
      />,
    )

    const alpha = screen.getByDisplayValue("alpha")
    await user.type(alpha, "!")
    expect(screen.getByDisplayValue("alpha!")).toBeInTheDocument()

    // each item row has a "×" remove button
    const removeButtons = screen.getAllByRole("button", { name: "×" })
    expect(removeButtons).toHaveLength(2)
    await user.click(removeButtons[0])
    // alpha! removed, beta remains
    expect(screen.queryByDisplayValue("alpha!")).not.toBeInTheDocument()
    expect(screen.getByDisplayValue("beta")).toBeInTheDocument()
  })
})

// ── Autosave integration via real useArtifactAutosave hook ────────────────────

describe("MeetingRecorder - autosave + SaveBadge", () => {
  it("debounced markDirty fires a PATCH and the badge transitions to Saved", async () => {
    render(<MeetingRecorder artifact={artifact()} />)
    const user = setupUser()

    const ta = screen.getByPlaceholderText(/Paste the meeting transcript/)
    await user.type(ta, "x")
    // dirty immediately
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument()

    // advance past the 900ms debounce → flush() PATCHes via apiFetch
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })

    await waitFor(() => {
      const patch = apiFetchMock.mock.calls.find(
        (c) => typeof c[0] === "string" && c[0] === "/v1/artifacts/art-1" && c[1]?.method === "PATCH",
      )
      expect(patch).toBeTruthy()
    })
    await screen.findByText(/^Saved/)
  })

  it("saveNow with no pending changes marks the badge Saved immediately", async () => {
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    // header Save button (text "Save")
    await user.click(screen.getByRole("button", { name: /^Save$/ }))
    expect(await screen.findByText("Saved")).toBeInTheDocument()
  })

  it("shows a Save failed badge when the autosave PATCH rejects", async () => {
    apiFetchMock.mockImplementation((path: string, init?: { method?: string }) => {
      if (init?.method === "PATCH") return Promise.reject(new Error("patch failed"))
      return Promise.resolve({})
    })
    const user = setupUser()
    render(<MeetingRecorder artifact={artifact()} />)
    const ta = screen.getByPlaceholderText(/Paste the meeting transcript/)
    await user.type(ta, "z")
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(await screen.findByText(/Save failed: patch failed/)).toBeInTheDocument()
  })
})

// ── Artifact swap resets local state ─────────────────────────────────────────

describe("MeetingRecorder - artifact id change", () => {
  it("re-reads fields and resets recorder state when the artifact id changes", async () => {
    const { rerender } = render(
      <MeetingRecorder
        artifact={artifact({ id: "a-1", title: "First", structured_data: { transcript: "one" } })}
      />,
    )
    expect(screen.getByDisplayValue("one")).toBeInTheDocument()
    expect(screen.getByDisplayValue("First")).toBeInTheDocument()

    rerender(
      <MeetingRecorder
        artifact={artifact({ id: "a-2", title: "Second", structured_data: { transcript: "two" } })}
      />,
    )
    await waitFor(() => expect(screen.getByDisplayValue("two")).toBeInTheDocument())
    expect(screen.getByDisplayValue("Second")).toBeInTheDocument()
    expect(screen.queryByDisplayValue("one")).not.toBeInTheDocument()
  })
})

// ── Unmount cleanup (cleanup effect) ─────────────────────────────────────────

describe("MeetingRecorder - unmount cleanup", () => {
  it("stops an active recorder and revokes the object URL on unmount", async () => {
    const { unmount } = render(<MeetingRecorder artifact={artifact()} />)
    const { mr } = await recordAndStop()
    // a fresh object URL exists; clear the recorder so cleanup's stop() runs
    mr.state = "recording"
    mr.stop.mockClear()
    revokeObjectURL.mockClear()

    unmount()

    // cleanup effect: stops the live recorder and revokes the audio URL
    expect(mr.stop).toHaveBeenCalled()
    expect(revokeObjectURL).toHaveBeenCalled()
  })
})
