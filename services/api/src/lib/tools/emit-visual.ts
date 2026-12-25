/**
 * emit_visual - Sandy voice-only tool.
 *
 * The fast-model "one-shot JSON wrapper carrying SVG inside `content`"
 * path was unreliable: long SVGs hit token caps mid-string, escapes
 * went wrong, JSON broke. This tool moves visual production to a
 * dedicated tool round on a stronger model. The model calls
 * `emit_visual({format, content})`; we validate; on failure the
 * tool returns a SPECIFIC error string (parse_error, oversized,
 * external_script, mixed_content, …) so the model can retry on the
 * next loop round (chat-bridge gives it MAX_TOOL_ROUNDS-1 = 4 retries).
 *
 * Validation rules:
 *   - format ∈ {html, markdown, svg}
 *   - content ≤ 64 KB
 *   - HTML / SVG: no <script src=…>, no <link rel=stylesheet href=…css>,
 *     no http:// src/href (mixed content is blocked by the browser
 *     when the page is served https - we reject server-side so the
 *     iframe doesn't render half a broken artifact)
 *   - SVG: must contain a <svg> root and all tags must balance
 *     (tiny stack-based well-formedness check; no new dep)
 *
 * On success we return `success:true` + the validated `artifact`.
 * The chat-bridge stashes the artifact on a closure (NOT on the
 * ToolContext schema - keeping registry.ts's surface unchanged) and
 * the route picks it up after the loop returns.
 */

export type EmitVisualFormat = "html" | "markdown" | "svg"

export interface EmitVisualArgs {
  format: EmitVisualFormat
  content: string
}

export interface EmitVisualResult {
  success: boolean
  /** Operator/LLM-readable status - what the model sees as the tool's
   *  output. Specific enough that a retry round can fix the issue. */
  result: string
  /** Present only on success - what the route ships out as the visual. */
  artifact?: { format: EmitVisualFormat; content: string }
}

export const EMIT_VISUAL_MAX_BYTES = 64_000

const VALID_FORMATS: ReadonlyArray<EmitVisualFormat> = ["html", "markdown", "svg"] as const

export function validateVisualArtifact(args: unknown): EmitVisualResult {
  if (!args || typeof args !== "object") {
    return { success: false, result: "bad_args: emit_visual requires an object with {format, content}" }
  }
  const a = args as { format?: unknown; content?: unknown }

  if (typeof a.format !== "string" || !(VALID_FORMATS as ReadonlyArray<string>).includes(a.format)) {
    return { success: false, result: `bad_format: must be one of ${VALID_FORMATS.join(", ")} (got ${JSON.stringify(a.format)})` }
  }
  const format = a.format as EmitVisualFormat

  if (typeof a.content !== "string" || a.content.length === 0) {
    return { success: false, result: "empty_content: content must be a non-empty string" }
  }
  const content = a.content

  if (content.length > EMIT_VISUAL_MAX_BYTES) {
    return { success: false, result: `oversized: ${content.length} bytes (max ${EMIT_VISUAL_MAX_BYTES})` }
  }

  // External-resource gates - apply to HTML and SVG.
  if (format === "html" || format === "svg") {
    if (/<script\b[^>]*\bsrc\s*=/i.test(content)) {
      return { success: false, result: "external_script: <script src=...> is not allowed (sandboxed iframe has no network). Inline <script> is also blocked by sandbox=\"\"." }
    }
    if (/<link\b[^>]*\brel\s*=\s*["']?stylesheet/i.test(content)) {
      return { success: false, result: "external_stylesheet: <link rel=stylesheet> is not allowed. Use inline <style>...</style> or a style=\"\" attribute." }
    }
    if (/<link\b[^>]*\bhref\s*=[^>]*\.css/i.test(content)) {
      return { success: false, result: "external_stylesheet: <link href=*.css> is not allowed. Use inline <style>...</style> or a style=\"\" attribute." }
    }
    // Reject http:// in src= or href= attributes (mixed content blocked
    // by the browser when the dashboard is served over https).
    const httpRef = content.match(/\b(?:src|href)\s*=\s*["']http:\/\/[^"']+["']/i)
    if (httpRef) {
      return { success: false, result: `mixed_content: ${httpRef[0]} - use https:// only (page is https; mixed content is blocked).` }
    }
    // Reject script-style javascript: pseudo-URLs.
    const jsRef = content.match(/\b(?:src|href)\s*=\s*["']javascript:[^"']*["']/i)
    if (jsRef) {
      return { success: false, result: `javascript_pseudo_url: ${jsRef[0]} - not allowed.` }
    }
  }

  // SVG well-formedness - minimal stack-based check.
  if (format === "svg") {
    if (!/<svg\b/i.test(content)) {
      return { success: false, result: "missing_svg_root: SVG content must include a <svg> element." }
    }
    const balance = checkXmlBalance(content)
    if (!balance.ok) {
      return { success: false, result: `parse_error: ${balance.reason}` }
    }
  }

  // OK.
  return {
    success: true,
    result: `ok ${format} ${content.length}b`,
    artifact: { format, content },
  }
}

/**
 * Tiny stack-based XML well-formedness check. Handles:
 *  - comments <!-- … -->
 *  - CDATA sections <![CDATA[…]]>
 *  - processing instructions <?xml … ?>
 *  - DOCTYPE / DTD <!DOCTYPE …>
 *  - self-closing tags <foo … />
 *  - open + close tags
 *
 * Stops at the first imbalance and returns a specific reason.
 * No external dependency.
 */
export function checkXmlBalance(s: string): { ok: boolean; reason: string } {
  const stack: string[] = []
  let i = 0
  while (i < s.length) {
    if (s[i] !== "<") { i++; continue }

    if (s.startsWith("<!--", i)) {
      const end = s.indexOf("-->", i + 4)
      if (end < 0) return { ok: false, reason: "unclosed comment" }
      i = end + 3; continue
    }
    if (s.startsWith("<![CDATA[", i)) {
      const end = s.indexOf("]]>", i + 9)
      if (end < 0) return { ok: false, reason: "unclosed CDATA" }
      i = end + 3; continue
    }
    if (s.startsWith("<?", i) || s.startsWith("<!", i)) {
      // <?xml ?> or <!DOCTYPE …>
      const end = s.indexOf(">", i)
      if (end < 0) return { ok: false, reason: "unclosed PI/DOCTYPE" }
      i = end + 1; continue
    }

    if (s[i + 1] === "/") {
      // Closing tag </name>
      const end = s.indexOf(">", i + 2)
      if (end < 0) return { ok: false, reason: "unclosed closing tag" }
      const name = s.slice(i + 2, end).trim().split(/\s/)[0]
      if (stack.length === 0) return { ok: false, reason: `closing </${name}> with no matching open` }
      const top = stack.pop()
      if (top !== name) return { ok: false, reason: `closing </${name}> does not match open <${top}>` }
      i = end + 1; continue
    }

    // Opening tag <name …> or self-closing <name … />
    const end = s.indexOf(">", i + 1)
    if (end < 0) return { ok: false, reason: "unclosed opening tag" }
    const inner = s.slice(i + 1, end)
    const trimmed = inner.trim()
    const name = trimmed.split(/[\s/]/)[0]
    const selfClosing = trimmed.endsWith("/")
    if (!selfClosing) stack.push(name)
    i = end + 1
  }
  if (stack.length > 0) return { ok: false, reason: `unclosed tags: ${stack.join(", ")}` }
  return { ok: true, reason: "" }
}
