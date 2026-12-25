/**
 * AI diagram generation pipeline:
 *   prompt → /v1/drawings/generate (Anthropic via LiteLLM) → Mermaid markdown
 *          → @excalidraw/mermaid-to-excalidraw (parseMermaidToExcalidraw)
 *          → @excalidraw/excalidraw (convertToExcalidrawElements)
 *          → Excalidraw elements ready to drop into the scene
 *
 * The Anthropic call is server-side (services/api/src/routes/drawings.ts) so
 * the API key never touches the browser.
 */

import { apiFetch } from "./api"

export const MAX_PROMPT_LENGTH = 500

export interface GeneratedDiagram {
  elements: unknown[]
  files: Record<string, unknown>
  mermaid: string
  prompt: string
}

async function fetchMermaid(prompt: string, retry = false, model?: string): Promise<string> {
  const result = await apiFetch<{ mermaid: string }>("/v1/drawings/generate", {
    method: "POST",
    body: JSON.stringify({
      description: prompt,
      retry,
      // Send model only when caller chose one; otherwise the route uses
      // its DIAGRAM_DEFAULT_MODEL (claude-sonnet-4-6).
      ...(model ? { model } : {}),
    }),
  })
  return (result.mermaid ?? "").trim()
}

// Mermaid uses `<br/>` for soft line breaks inside labels, but the
// excalidraw text renderer doesn't parse HTML - the tag shows up
// literally on the canvas. Translate every variant (with/without
// slash, any case, optional whitespace, HTML-entity-escaped) into a
// real newline. Runs on every text-bearing element after conversion
// so it also rescues any tags the LLM still emits despite the prompt
// rule against them.
const BR_TAG = /(?:&lt;|<)\s*br\s*\/?\s*(?:&gt;|>)/gi

function stripBreakTags(value: string): string {
  return value.replace(BR_TAG, "\n")
}

function sanitizeBreaks(elements: unknown[]): unknown[] {
  return (elements as Array<Record<string, unknown>>).map((el) => {
    if (el.type !== "text") return el
    const next: Record<string, unknown> = { ...el }
    if (typeof next.text === "string") next.text = stripBreakTags(next.text)
    if (typeof next.originalText === "string") next.originalText = stripBreakTags(next.originalText)
    return next
  })
}

async function mermaidToElements(mermaid: string): Promise<{ elements: unknown[]; files: Record<string, unknown> }> {
  const [{ parseMermaidToExcalidraw }, exc] = await Promise.all([
    import("@excalidraw/mermaid-to-excalidraw"),
    import("@excalidraw/excalidraw"),
  ])
  const { elements: skeleton, files } = await parseMermaidToExcalidraw(mermaid, {
    themeVariables: { fontSize: "20px" },
  })
  const elements = exc.convertToExcalidrawElements(skeleton as never)
  return { elements: sanitizeBreaks(elements as unknown[]), files: (files ?? {}) as Record<string, unknown> }
}

/**
 * Generate a diagram from a natural-language prompt.
 * Retries the LLM call once with a hint if Mermaid parsing fails.
 * Throws a friendly error message if both attempts fail.
 *
 * `model` is optional - when omitted, the backend uses its default
 * (claude-sonnet-4-6). When provided, must be a name from /v1/models;
 * the route validates against model_registry and rejects unknown or
 * disabled models with HTTP 400.
 */
export async function generateDiagramFromPrompt(prompt: string, model?: string): Promise<GeneratedDiagram> {
  const trimmed = prompt.trim()
  if (!trimmed) throw new Error("Please describe the diagram you want.")
  if (trimmed.length > MAX_PROMPT_LENGTH) {
    throw new Error(`Description too long (max ${MAX_PROMPT_LENGTH} characters).`)
  }

  // First attempt
  const firstMermaid = await fetchMermaid(trimmed, false, model)
  try {
    const { elements, files } = await mermaidToElements(firstMermaid)
    // Stamp the original prompt onto each element so users can later
    // regenerate or audit how the diagram was made. Stored under customData
    // (Excalidraw's standard slot for app-specific metadata).
    const stamped = (elements as Array<Record<string, unknown>>).map((el) => ({
      ...el,
      customData: { ...((el.customData as Record<string, unknown> | undefined) ?? {}), aiPrompt: trimmed },
    }))
    return { elements: stamped, files, mermaid: firstMermaid, prompt: trimmed }
  } catch {
    // Retry once with the hint
    const retryMermaid = await fetchMermaid(trimmed, true, model)
    try {
      const { elements, files } = await mermaidToElements(retryMermaid)
      const stamped = (elements as Array<Record<string, unknown>>).map((el) => ({
        ...el,
        customData: { ...((el.customData as Record<string, unknown> | undefined) ?? {}), aiPrompt: trimmed },
      }))
      return { elements: stamped, files, mermaid: retryMermaid, prompt: trimmed }
    } catch {
      throw new Error("Couldn't generate that diagram. Try rephrasing your description.")
    }
  }
}

export const EXAMPLE_PROMPTS: string[] = [
  "user login flow",
  "microservices architecture",
  "deployment pipeline",
  "auth flow with OAuth",
  "git branching strategy",
]
