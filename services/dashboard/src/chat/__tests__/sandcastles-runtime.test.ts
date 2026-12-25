/**
 * sandcastles-runtime - chat API client coverage.
 *
 * This is a pure-LOGIC module (no React, no audio/canvas/speech). It exports
 * four async functions that all funnel through `apiFetch` from `../lib/api`:
 *   - refineWithFlow(prompt)              → POST /v1/chat/flow-refine
 *   - sendMessage(text, opts)             → POST /v1/chat, maps response→ChatMessage
 *   - loadConversationMessages(id)        → GET  /v1/conversations/:id/messages
 *   - submitFeedback(id, rating, opts)    → POST /v1/messages/:id/feedback
 *
 * The only seam is `../../lib/api` (one extra "../" because this test lives in
 * src/chat/__tests__/, while the SUT imports its sibling lib as "../lib/api").
 * We mock apiFetch and assert (a) the exact path/options each call emits and
 * (b) the response→ChatMessage mapping, exercising every branch in the body
 * builder and the privacy/ephemeral/task_id fallbacks.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({ apiFetch: vi.fn() }))

import { apiFetch } from "../../lib/api"
import {
  refineWithFlow,
  sendMessage,
  loadConversationMessages,
  submitFeedback,
  type FlowMeta,
} from "../sandcastles-runtime"

const apiFetchMock = apiFetch as unknown as Mock

function makeFlowMeta(overrides: Partial<FlowMeta> = {}): FlowMeta {
  return {
    refined: true,
    prompt: "p",
    original_prompt: "orig",
    rewritten_prompt: "rewritten",
    skipped: false,
    fallback: false,
    retried: false,
    captured_all_details_first: true,
    captured_all_details_second: null,
    missing_or_uncertain: null,
    latency_ms: 12,
    cost_usd: 0.0001,
    ...overrides,
  }
}

/** Default well-formed /v1/chat response. Spread overrides to vary branches. */
function chatResponse(overrides: Record<string, unknown> = {}) {
  return {
    response: "hello there",
    conversation_id: "conv-1",
    task_id: "task-42",
    model_used: "claude-opus",
    assistant_id: "asst-1",
    assistant_slug: "sandy",
    tokens: { input: 10, output: 20 },
    latency_ms: 99,
    ...overrides,
  }
}

beforeEach(() => {
  apiFetchMock.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── refineWithFlow ───────────────────────────────────────────────────────────
describe("refineWithFlow", () => {
  it("POSTs the prompt to the flow-refine endpoint and returns the meta", async () => {
    const meta = makeFlowMeta()
    apiFetchMock.mockResolvedValueOnce(meta)

    const result = await refineWithFlow("draft me an email")

    expect(result).toBe(meta)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    const [path, options] = apiFetchMock.mock.calls[0]
    expect(path).toBe("/v1/chat/flow-refine")
    expect(options.method).toBe("POST")
    expect(JSON.parse(options.body)).toEqual({ prompt: "draft me an email" })
  })

  it("propagates rejections from apiFetch", async () => {
    apiFetchMock.mockRejectedValueOnce(new Error("flow boom"))
    await expect(refineWithFlow("x")).rejects.toThrow("flow boom")
  })
})

// ── sendMessage ──────────────────────────────────────────────────────────────
describe("sendMessage", () => {
  it("sends a minimal body (no opts) and maps the response to an assistant message", async () => {
    apiFetchMock.mockResolvedValueOnce(chatResponse())

    const out = await sendMessage("hi")

    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    const [path, options] = apiFetchMock.mock.calls[0]
    expect(path).toBe("/v1/chat")
    expect(options.method).toBe("POST")
    expect(options.signal).toBeUndefined()

    const body = JSON.parse(options.body)
    // Always-present keys (assistant/conversation_id present but undefined → dropped by JSON.stringify)
    expect(body).toEqual({ message: "hi" })

    // Mapping
    expect(out.conversationId).toBe("conv-1")
    expect(out.message).toMatchObject({
      id: "task-42",
      role: "assistant",
      content: "hello there",
      model_used: "claude-opus",
      assistant_slug: "sandy",
      tokens: { input: 10, output: 20 },
      latency_ms: 99,
      privacy_tier: "cloud",
      ephemeral: false,
    })
    expect(typeof out.message.created_at).toBe("string")
    expect(Number.isNaN(Date.parse(out.message.created_at))).toBe(false)
  })

  it("omits model when it is 'auto'", async () => {
    apiFetchMock.mockResolvedValueOnce(chatResponse())
    await sendMessage("hi", { model: "auto" })
    const body = JSON.parse(apiFetchMock.mock.calls[0][1].body)
    expect(body).not.toHaveProperty("model")
  })

  it("includes model when a specific model is given", async () => {
    apiFetchMock.mockResolvedValueOnce(chatResponse())
    await sendMessage("hi", { model: "claude-opus" })
    const body = JSON.parse(apiFetchMock.mock.calls[0][1].body)
    expect(body.model).toBe("claude-opus")
  })

  it("forwards assistant, conversationId, skill, and project", async () => {
    apiFetchMock.mockResolvedValueOnce(chatResponse())
    await sendMessage("hi", {
      assistant: "sandy",
      conversationId: "conv-prev",
      skill: "writer",
      project: "proj-7",
    })
    const body = JSON.parse(apiFetchMock.mock.calls[0][1].body)
    expect(body.assistant).toBe("sandy")
    expect(body.conversation_id).toBe("conv-prev")
    expect(body.skill).toBe("writer")
    expect(body.project).toBe("proj-7")
  })

  it("privacy='required' sets privacy on body and tags the message as local/Private", async () => {
    apiFetchMock.mockResolvedValueOnce(chatResponse())
    const out = await sendMessage("hi", { privacy: "required" })
    const body = JSON.parse(apiFetchMock.mock.calls[0][1].body)
    expect(body.privacy).toBe("required")
    expect(out.message.privacy_tier).toBe("local")
  })

  it("privacy='preferred' sets privacy on body but keeps the message cloud/Standard", async () => {
    apiFetchMock.mockResolvedValueOnce(chatResponse())
    const out = await sendMessage("hi", { privacy: "preferred" })
    const body = JSON.parse(apiFetchMock.mock.calls[0][1].body)
    expect(body.privacy).toBe("preferred")
    expect(out.message.privacy_tier).toBe("cloud")
  })

  it("mode='btw' is forwarded and ephemeral responses are flagged", async () => {
    apiFetchMock.mockResolvedValueOnce(chatResponse({ ephemeral: true }))
    const out = await sendMessage("quick q", { mode: "btw", conversationId: "conv-1" })
    const body = JSON.parse(apiFetchMock.mock.calls[0][1].body)
    expect(body.mode).toBe("btw")
    expect(out.message.ephemeral).toBe(true)
  })

  it("includes attachment_ids when the array is non-empty", async () => {
    apiFetchMock.mockResolvedValueOnce(chatResponse())
    await sendMessage("see file", { attachmentIds: ["f1", "f2"] })
    const body = JSON.parse(apiFetchMock.mock.calls[0][1].body)
    expect(body.attachment_ids).toEqual(["f1", "f2"])
  })

  it("omits attachment_ids when the array is empty", async () => {
    apiFetchMock.mockResolvedValueOnce(chatResponse())
    await sendMessage("no files", { attachmentIds: [] })
    const body = JSON.parse(apiFetchMock.mock.calls[0][1].body)
    expect(body).not.toHaveProperty("attachment_ids")
  })

  it("falls back to a btw-<timestamp> id when task_id is missing", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1700000000000)
    apiFetchMock.mockResolvedValueOnce(chatResponse({ task_id: "" }))
    const out = await sendMessage("hi")
    expect(out.message.id).toBe("btw-1700000000000")
  })

  it("ephemeral is false when the response omits the flag (non-true values)", async () => {
    apiFetchMock.mockResolvedValueOnce(chatResponse({ ephemeral: undefined }))
    const out = await sendMessage("hi")
    expect(out.message.ephemeral).toBe(false)
  })

  it("passes the AbortSignal through to apiFetch", async () => {
    apiFetchMock.mockResolvedValueOnce(chatResponse())
    const controller = new AbortController()
    await sendMessage("hi", { signal: controller.signal })
    expect(apiFetchMock.mock.calls[0][1].signal).toBe(controller.signal)
  })

  it("propagates rejections (e.g. aborted / network error)", async () => {
    apiFetchMock.mockRejectedValueOnce(new Error("aborted"))
    await expect(sendMessage("hi")).rejects.toThrow("aborted")
  })
})

// ── loadConversationMessages ─────────────────────────────────────────────────
describe("loadConversationMessages", () => {
  it("GETs the conversation messages endpoint and unwraps the messages array", async () => {
    const messages = [
      { id: "m1", role: "user", content: "hi", created_at: "2026-01-01T00:00:00Z" },
      { id: "m2", role: "assistant", content: "yo", created_at: "2026-01-01T00:00:01Z" },
    ]
    apiFetchMock.mockResolvedValueOnce({ messages })

    const out = await loadConversationMessages("conv-9")

    expect(out).toEqual(messages)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    const [path, options] = apiFetchMock.mock.calls[0]
    expect(path).toBe("/v1/conversations/conv-9/messages")
    // No options → plain GET
    expect(options).toBeUndefined()
  })

  it("propagates rejections from apiFetch", async () => {
    apiFetchMock.mockRejectedValueOnce(new Error("not found"))
    await expect(loadConversationMessages("missing")).rejects.toThrow("not found")
  })
})

// ── submitFeedback ───────────────────────────────────────────────────────────
describe("submitFeedback", () => {
  it("POSTs a thumbs-up with only the rating when no opts are given", async () => {
    apiFetchMock.mockResolvedValueOnce(undefined)

    await submitFeedback("msg-1", "up")

    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    const [path, options] = apiFetchMock.mock.calls[0]
    expect(path).toBe("/v1/messages/msg-1/feedback")
    expect(options.method).toBe("POST")
    const body = JSON.parse(options.body)
    expect(body.rating).toBe("up")
    // Optional fields are undefined → stripped by JSON.stringify
    expect(body).toEqual({ rating: "up" })
  })

  it("POSTs a thumbs-down with all optional metadata", async () => {
    apiFetchMock.mockResolvedValueOnce(undefined)

    await submitFeedback("msg-2", "down", {
      note: "wrong answer",
      task_id: "task-9",
      model_used: "claude-opus",
      assistant_slug: "sandy",
    })

    const [path, options] = apiFetchMock.mock.calls[0]
    expect(path).toBe("/v1/messages/msg-2/feedback")
    expect(JSON.parse(options.body)).toEqual({
      rating: "down",
      note: "wrong answer",
      task_id: "task-9",
      model_used: "claude-opus",
      assistant_slug: "sandy",
    })
  })

  it("propagates rejections from apiFetch", async () => {
    apiFetchMock.mockRejectedValueOnce(new Error("feedback boom"))
    await expect(submitFeedback("msg-3", "up")).rejects.toThrow("feedback boom")
  })
})
