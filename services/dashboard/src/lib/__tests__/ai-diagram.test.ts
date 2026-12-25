/**
 * Coverage suite for lib/ai-diagram - the prompt → Mermaid → Excalidraw
 * generation pipeline.
 *
 * The module pulls apiFetch from "./api" and dynamically imports the two
 * @excalidraw packages inside mermaidToElements(). We mock all three so we
 * can script the LLM round-trip and the Mermaid→element conversion, then
 * drive every branch of generateDiagramFromPrompt plus the pure helpers
 * (sanitizeBreaks / stripBreakTags) that run on the converted elements.
 *
 * Vitest, jsdom environment (per vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"

// ── apiFetch mock (the LLM round-trip seam) ─────────────────────────────────
const apiFetchMock = vi.fn()
vi.mock("../api", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

// ── @excalidraw dynamic-import mocks ────────────────────────────────────────
// mermaidToElements() does `import("@excalidraw/mermaid-to-excalidraw")` and
// `import("@excalidraw/excalidraw")` in parallel, then calls
// parseMermaidToExcalidraw(mermaid, opts) and convertToExcalidrawElements(skeleton).
const parseMermaidToExcalidrawMock = vi.fn()
const convertToExcalidrawElementsMock = vi.fn()

vi.mock("@excalidraw/mermaid-to-excalidraw", () => ({
  parseMermaidToExcalidraw: (...args: unknown[]) => parseMermaidToExcalidrawMock(...args),
}))

vi.mock("@excalidraw/excalidraw", () => ({
  convertToExcalidrawElements: (...args: unknown[]) => convertToExcalidrawElementsMock(...args),
}))

// Import after the mocks are registered.
import {
  MAX_PROMPT_LENGTH,
  EXAMPLE_PROMPTS,
  generateDiagramFromPrompt,
} from "../ai-diagram"
import type { GeneratedDiagram } from "../ai-diagram"

type ElementRecord = Record<string, unknown>

/** Script apiFetch to return `{ mermaid }` for the Nth call (0-based). */
function scriptMermaid(...mermaids: Array<string | null | undefined>): void {
  apiFetchMock.mockImplementation(async () => {
    const next = mermaids.shift()
    if (next === undefined && mermaids.length === 0) {
      // Default once the script is exhausted: behave like an empty payload.
      return { mermaid: "" }
    }
    return { mermaid: next }
  })
}

beforeEach(() => {
  apiFetchMock.mockReset()
  parseMermaidToExcalidrawMock.mockReset()
  convertToExcalidrawElementsMock.mockReset()
  // Sensible default: parse yields a skeleton + empty files, convert echoes it.
  parseMermaidToExcalidrawMock.mockResolvedValue({ elements: [], files: {} })
  convertToExcalidrawElementsMock.mockReturnValue([])
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// ── Module constants ────────────────────────────────────────────────────────
describe("module constants", () => {
  it("exposes MAX_PROMPT_LENGTH = 500", () => {
    expect(MAX_PROMPT_LENGTH).toBe(500)
  })

  it("ships the five canned EXAMPLE_PROMPTS", () => {
    expect(EXAMPLE_PROMPTS).toEqual([
      "user login flow",
      "microservices architecture",
      "deployment pipeline",
      "auth flow with OAuth",
      "git branching strategy",
    ])
    expect(EXAMPLE_PROMPTS).toHaveLength(5)
  })
})

// ── Input validation (runs before any I/O) ──────────────────────────────────
describe("generateDiagramFromPrompt - input validation", () => {
  it("rejects an empty prompt before calling the API", async () => {
    await expect(generateDiagramFromPrompt("")).rejects.toThrow(
      "Please describe the diagram you want.",
    )
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it("rejects a whitespace-only prompt (trims to empty)", async () => {
    await expect(generateDiagramFromPrompt("   \n\t  ")).rejects.toThrow(
      "Please describe the diagram you want.",
    )
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it("rejects a prompt longer than MAX_PROMPT_LENGTH (after trim)", async () => {
    const tooLong = "x".repeat(MAX_PROMPT_LENGTH + 1)
    await expect(generateDiagramFromPrompt(tooLong)).rejects.toThrow(
      `Description too long (max ${MAX_PROMPT_LENGTH} characters).`,
    )
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it("accepts a prompt of exactly MAX_PROMPT_LENGTH (boundary is inclusive)", async () => {
    const exact = "x".repeat(MAX_PROMPT_LENGTH)
    scriptMermaid("graph TD; A-->B")
    parseMermaidToExcalidrawMock.mockResolvedValue({ elements: [{ id: "a" }], files: {} })
    convertToExcalidrawElementsMock.mockReturnValue([{ id: "a", type: "rectangle" }])

    const result = await generateDiagramFromPrompt(exact)
    expect(result.prompt).toBe(exact)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
  })
})

// ── Happy path - first attempt succeeds ─────────────────────────────────────
describe("generateDiagramFromPrompt - first-attempt success", () => {
  it("returns a stamped diagram and trims the prompt", async () => {
    scriptMermaid("  graph TD; A-->B  ")
    parseMermaidToExcalidrawMock.mockResolvedValue({
      elements: [{ id: "n1" }],
      files: { f1: { mimeType: "image/png" } },
    })
    convertToExcalidrawElementsMock.mockReturnValue([
      { id: "n1", type: "rectangle" },
    ])

    const result = await generateDiagramFromPrompt("  draw me a flow  ")

    expect(result).toEqual<GeneratedDiagram>({
      elements: [
        { id: "n1", type: "rectangle", customData: { aiPrompt: "draw me a flow" } },
      ],
      files: { f1: { mimeType: "image/png" } },
      // fetchMermaid trims the returned markdown.
      mermaid: "graph TD; A-->B",
      prompt: "draw me a flow",
    })

    // Only one LLM call on the happy path.
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    // No retry occurred -> parse/convert each ran exactly once.
    expect(parseMermaidToExcalidrawMock).toHaveBeenCalledTimes(1)
    expect(convertToExcalidrawElementsMock).toHaveBeenCalledTimes(1)
  })

  it("merges aiPrompt into pre-existing customData without clobbering", async () => {
    scriptMermaid("graph TD; A-->B")
    parseMermaidToExcalidrawMock.mockResolvedValue({ elements: [{ id: "n1" }], files: {} })
    convertToExcalidrawElementsMock.mockReturnValue([
      { id: "n1", type: "rectangle", customData: { keep: 1 } },
    ])

    const result = await generateDiagramFromPrompt("keep my data")
    expect(result.elements[0]).toEqual({
      id: "n1",
      type: "rectangle",
      customData: { keep: 1, aiPrompt: "keep my data" },
    })
  })

  it("defaults files to {} when the parser returns no files map", async () => {
    scriptMermaid("graph TD; A-->B")
    // files explicitly undefined -> mermaidToElements coalesces to {}.
    parseMermaidToExcalidrawMock.mockResolvedValue({
      elements: [{ id: "n1" }],
      files: undefined,
    })
    convertToExcalidrawElementsMock.mockReturnValue([{ id: "n1", type: "rectangle" }])

    const result = await generateDiagramFromPrompt("no files")
    expect(result.files).toEqual({})
  })

  it("treats a missing mermaid field as an empty string (?? branch)", async () => {
    // apiFetch resolves an object with no `mermaid` key at all.
    apiFetchMock.mockResolvedValue({})
    parseMermaidToExcalidrawMock.mockResolvedValue({ elements: [], files: {} })
    convertToExcalidrawElementsMock.mockReturnValue([])

    const result = await generateDiagramFromPrompt("blank")
    expect(result.mermaid).toBe("")
    // The empty string is still handed to the parser.
    expect(parseMermaidToExcalidrawMock).toHaveBeenCalledWith("", {
      themeVariables: { fontSize: "20px" },
    })
  })
})

// ── fetchMermaid request shaping ────────────────────────────────────────────
describe("generateDiagramFromPrompt - request body shaping", () => {
  it("omits `model` from the body when no model is supplied", async () => {
    scriptMermaid("graph TD; A-->B")
    await generateDiagramFromPrompt("no model")

    expect(apiFetchMock).toHaveBeenCalledWith("/v1/drawings/generate", {
      method: "POST",
      body: JSON.stringify({ description: "no model", retry: false }),
    })
    const body = JSON.parse((apiFetchMock.mock.calls[0][1] as RequestInit).body as string)
    expect(body).not.toHaveProperty("model")
  })

  it("includes `model` and retry:false on the first attempt when supplied", async () => {
    scriptMermaid("graph TD; A-->B")
    await generateDiagramFromPrompt("with model", "claude-sonnet-4-6")

    expect(apiFetchMock).toHaveBeenCalledWith("/v1/drawings/generate", {
      method: "POST",
      body: JSON.stringify({
        description: "with model",
        retry: false,
        model: "claude-sonnet-4-6",
      }),
    })
  })
})

// ── Retry path - first parse/convert fails, second succeeds ─────────────────
describe("generateDiagramFromPrompt - retry behavior", () => {
  it("retries with retry:true once when the first conversion throws, then succeeds", async () => {
    scriptMermaid("bad-mermaid", "graph TD; A-->B")
    // First parse rejects -> caught -> retry. Second parse resolves.
    parseMermaidToExcalidrawMock
      .mockRejectedValueOnce(new Error("parse error"))
      .mockResolvedValueOnce({ elements: [{ id: "ok" }], files: {} })
    convertToExcalidrawElementsMock.mockReturnValue([{ id: "ok", type: "rectangle" }])

    const result = await generateDiagramFromPrompt("retry me", "model-x")

    // Final result reflects the *retry* mermaid markdown.
    expect(result.mermaid).toBe("graph TD; A-->B")
    expect(result.prompt).toBe("retry me")
    expect(result.elements[0]).toMatchObject({
      id: "ok",
      customData: { aiPrompt: "retry me" },
    })

    // Two LLM calls: first retry:false, second retry:true; model echoed both times.
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse((apiFetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({
      description: "retry me",
      retry: false,
      model: "model-x",
    })
    expect(JSON.parse((apiFetchMock.mock.calls[1][1] as RequestInit).body as string)).toEqual({
      description: "retry me",
      retry: true,
      model: "model-x",
    })
  })

  it("retries when the first convert step throws (not just parse)", async () => {
    scriptMermaid("first", "second")
    parseMermaidToExcalidrawMock.mockResolvedValue({ elements: [{ id: "n" }], files: {} })
    convertToExcalidrawElementsMock
      .mockImplementationOnce(() => {
        throw new Error("convert boom")
      })
      .mockReturnValueOnce([{ id: "n", type: "rectangle" }])

    const result = await generateDiagramFromPrompt("convert retry")
    expect(result.mermaid).toBe("second")
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
  })

  it("throws the friendly message when both attempts fail", async () => {
    scriptMermaid("bad1", "bad2")
    parseMermaidToExcalidrawMock.mockRejectedValue(new Error("always fails"))

    await expect(generateDiagramFromPrompt("hopeless")).rejects.toThrow(
      "Couldn't generate that diagram. Try rephrasing your description.",
    )
    // Two LLM calls were made before giving up.
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
  })

  it("propagates a fetch-layer error from the first attempt without retrying", async () => {
    // apiFetch itself rejects (e.g. network/HTTP error) -> not caught by the
    // inner try/catch, so it bubbles and no retry is attempted.
    apiFetchMock.mockRejectedValueOnce(new Error("HTTP 500"))

    await expect(generateDiagramFromPrompt("network down")).rejects.toThrow("HTTP 500")
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(parseMermaidToExcalidrawMock).not.toHaveBeenCalled()
  })
})

// ── sanitizeBreaks / stripBreakTags (run on converted elements) ─────────────
describe("sanitizeBreaks via convertToExcalidrawElements output", () => {
  async function generateWith(elements: ElementRecord[]): Promise<GeneratedDiagram> {
    scriptMermaid("graph TD; A-->B")
    parseMermaidToExcalidrawMock.mockResolvedValue({ elements: [], files: {} })
    convertToExcalidrawElementsMock.mockReturnValue(elements)
    return generateDiagramFromPrompt("sanitize")
  }

  it("leaves non-text elements untouched (no text mutation)", async () => {
    const rect = { id: "r", type: "rectangle", text: "<br/>not a text element" }
    const result = await generateWith([rect])
    // The literal text on a rectangle must be preserved verbatim.
    expect(result.elements[0]).toMatchObject({
      type: "rectangle",
      text: "<br/>not a text element",
    })
  })

  it("rewrites <br/> in a text element's `text` into a newline", async () => {
    const result = await generateWith([
      { id: "t", type: "text", text: "line1<br/>line2" },
    ])
    expect(result.elements[0]).toMatchObject({ text: "line1\nline2" })
  })

  it("rewrites breaks in `originalText` as well", async () => {
    const result = await generateWith([
      { id: "t", type: "text", text: "a<br>b", originalText: "a<br>b" },
    ])
    expect(result.elements[0]).toMatchObject({
      text: "a\nb",
      originalText: "a\nb",
    })
  })

  it("handles every BR_TAG variant: plain, slash, uppercase, spaced, entity-escaped", async () => {
    const variants = "1<br>2<br/>3<BR />4<br />5&lt;br&gt;6&lt;br/&gt;7"
    const result = await generateWith([
      { id: "t", type: "text", text: variants },
    ])
    expect(result.elements[0]).toMatchObject({ text: "1\n2\n3\n4\n5\n6\n7" })
  })

  it("ignores text elements whose text/originalText are not strings", async () => {
    // type === "text" but the fields are not strings -> the typeof guards skip
    // both branches; the element is returned (spread) with fields intact.
    const result = await generateWith([
      { id: "t", type: "text", text: 42, originalText: null },
    ])
    expect(result.elements[0]).toMatchObject({
      type: "text",
      text: 42,
      originalText: null,
    })
  })

  it("returns an empty element list when conversion yields nothing", async () => {
    const result = await generateWith([])
    expect(result.elements).toEqual([])
  })

  it("passes the fixed themeVariables fontSize to the Mermaid parser", async () => {
    await generateWith([{ id: "t", type: "text", text: "x" }])
    expect(parseMermaidToExcalidrawMock).toHaveBeenCalledWith("graph TD; A-->B", {
      themeVariables: { fontSize: "20px" },
    })
  })
})
