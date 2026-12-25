/**
 * JSON parser used by the agent planner. Tolerates the failure modes
 * we see in practice: extended-thinking models that leak <thinking>
 * traces into the assistant content; chatty models that wrap the
 * response in prose; truncated output that ends mid-string. On final
 * failure the thrown error includes a slice of the raw response so a
 * human (or the dashboard) can see what the model actually returned.
 */

const PARSE_FAILURE_RAW_SLICE = 1500;

export function stripThinkingBlocks(text: string): string {
  return text
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
    .replace(/<reflection>[\s\S]*?<\/reflection>/gi, "")
    .replace(/<scratchpad>[\s\S]*?<\/scratchpad>/gi, "");
}

/**
 * Find the first balanced JSON object substring. Walks from the first
 * `{`, counting brace depth while respecting string literals and
 * escapes. Stops at the matching `}` (depth 0). Returns null if no
 * complete object can be located.
 *
 * Replaces a greedy `\{[\s\S]*\}` regex which spanned thinking-prefix
 * `{ ... }` examples and trailing real JSON, producing invalid spans.
 */
export function extractFirstBalancedObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escape) { escape = false; continue; }
    if (ch === "\\") { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function repairTruncated(text: string): string {
  // Stack of unclosed openers in nesting order. Closing in
  // count-only order (all `]` then all `}`) breaks for nestings
  // like `{ "items": [ { "key": "a"` which need `}]}`, not `]}}`.
  const stack: Array<"{" | "["> = [];
  let inString = false;
  let escape = false;
  for (const ch of text) {
    if (escape) { escape = false; continue; }
    if (ch === "\\") { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === "{") stack.push("{");
    else if (ch === "[") stack.push("[");
    else if (ch === "}" || ch === "]") stack.pop();
  }
  let out = text;
  if (inString) out += '"';
  while (stack.length > 0) {
    const opener = stack.pop();
    out += opener === "{" ? "}" : "]";
  }
  return out;
}

export class JsonParseError extends Error {
  readonly rawResponse: string;
  readonly cleanedLength: number;
  constructor(rawResponse: string, cleanedLength: number) {
    const slice = rawResponse.slice(0, PARSE_FAILURE_RAW_SLICE);
    const suffix = rawResponse.length > PARSE_FAILURE_RAW_SLICE ? " [truncated]" : "";
    super(
      `Failed to parse JSON from LLM response (${cleanedLength} chars). ` +
      `Raw response (first ${PARSE_FAILURE_RAW_SLICE} chars): ${slice}${suffix}`,
    );
    this.name = "JsonParseError";
    this.rawResponse = rawResponse;
    this.cleanedLength = cleanedLength;
  }
}

export function parseLlmJson(text: string): unknown {
  const original = text;
  const stripped = stripThinkingBlocks(text);
  const trimmed = stripped.trim();
  let cleaned = trimmed.replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "");

  try { return JSON.parse(cleaned); } catch { /* continue */ }

  const balanced = extractFirstBalancedObject(cleaned);
  if (balanced) {
    try { return JSON.parse(balanced); } catch { /* continue */ }
    cleaned = balanced;
  }

  const repaired = repairTruncated(cleaned);
  try { return JSON.parse(repaired); } catch { /* continue */ }

  const lastComplete = repaired.lastIndexOf('",');
  if (lastComplete > 0) {
    const truncated = repaired.slice(0, lastComplete + 1);
    const r2 = repairTruncated(truncated);
    try { return JSON.parse(r2); } catch { /* give up */ }
  }

  throw new JsonParseError(original, cleaned.length);
}
