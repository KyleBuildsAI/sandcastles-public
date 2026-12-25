/**
 * Conservative prefill token estimate.
 *
 * ASCII text averages ~4 characters per token, but non-ASCII codepoints (CJK
 * and friends) are far more token-dense (~1 token per character), so a plain
 * chars/4 estimate undercounts them by up to ~4x. We bias HIGH on purpose: this
 * estimate gates the chatjimmy-nano hard input cap, and undercounting would let
 * an oversized payload reach the upstream silent-empty-200 (an empty HTTP 200
 * with no error to catch).
 *
 * Both the nano routing-rule gate (via `inputTokenEstimate` at the call sites)
 * and the pre-dispatch guard in `llm.ts` use this single helper so they always
 * agree on the count.
 */
export function estimateTextTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) > 127) nonAscii++;
    else ascii++;
  }
  return Math.ceil(ascii / 4) + nonAscii;
}
