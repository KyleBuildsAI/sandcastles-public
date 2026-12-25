/**
 * Coverage suite for lib/llm-errors - the LiteLLM/provider error parser.
 * The module is pure (no I/O, no React), so every branch is exercised
 * directly through the exported parseLlmError; the internal
 * extractInnerMessage walker is covered transitively via crafted inputs.
 * Vitest, jsdom environment (config default), no mocks required.
 */
import { describe, it, expect } from "vitest"
import { parseLlmError } from "../llm-errors"
import type { ParsedLlmError } from "../llm-errors"

describe("parseLlmError - raw input coercion", () => {
  it("reads .message from an Error instance", () => {
    const r = parseLlmError(new Error("plain boom"))
    expect(r.raw).toBe("plain boom")
    // Not JSON-wrapped, no classifier hit -> generic fallback, no inner.
    expect(r.innerMessage).toBeNull()
    expect(r.title).toBe("Agent run failed")
    expect(r.body).toBe("Open technical details to see the full error.")
  })

  it("uses a string error verbatim as raw", () => {
    const r = parseLlmError("just a string")
    expect(r.raw).toBe("just a string")
    expect(r.innerMessage).toBeNull()
  })

  it("treats null as empty and returns the no-message result", () => {
    const r = parseLlmError(null)
    expect(r).toEqual<ParsedLlmError>({
      title: "Agent run failed",
      body: "No error message was recorded.",
      innerMessage: null,
      raw: "",
    })
  })

  it("treats undefined as empty as well (== null branch)", () => {
    const r = parseLlmError(undefined)
    expect(r.title).toBe("Agent run failed")
    expect(r.body).toBe("No error message was recorded.")
    expect(r.raw).toBe("")
  })

  it("JSON.stringifies a non-Error, non-string, non-null value", () => {
    const r = parseLlmError({ weird: "object", n: 1 })
    expect(r.raw).toBe(JSON.stringify({ weird: "object", n: 1 }))
    // Object stringifies to {"weird":"object","n":1}; starts with "{",
    // parses, but has no .error.message and no top-level .message -> break,
    // candidate unchanged -> inner null.
    expect(r.innerMessage).toBeNull()
    expect(r.title).toBe("Agent run failed")
  })

  it("an Error with an empty message falls into the empty-raw path", () => {
    const r = parseLlmError(new Error(""))
    expect(r.raw).toBe("")
    expect(r.body).toBe("No error message was recorded.")
  })
})

describe("extractInnerMessage (via parseLlmError) - JSON walking", () => {
  it("strips the 'LiteLLM request failed (NNN):' prefix and peels nested layers", () => {
    // Two layers: error.message is itself a JSON string with error.message.
    const innerJson = JSON.stringify({
      error: { message: "This model does not support assistant message prefill." },
    })
    const raw = `LiteLLM request failed (400): ${JSON.stringify({ error: { message: innerJson } })}`
    const r = parseLlmError(raw)
    expect(r.innerMessage).toBe(
      "This model does not support assistant message prefill.",
    )
    // Hits the prefill classifier.
    expect(r.title).toBe("Model rejected JSON-mode prefill")
    expect(r.raw).toBe(raw)
  })

  it("uses obj.error.message when present", () => {
    const raw = JSON.stringify({ error: { message: "rate limit exceeded" } })
    const r = parseLlmError(raw)
    expect(r.innerMessage).toBe("rate limit exceeded")
    expect(r.title).toBe("Provider rate-limited")
  })

  it("falls back to top-level .message when there is no .error wrapper", () => {
    // obj.error is undefined -> `?? obj`, so obj.message is read.
    const raw = JSON.stringify({ message: "model not found: foo" })
    const r = parseLlmError(raw)
    expect(r.innerMessage).toBe("model not found: foo")
    expect(r.title).toBe("Unknown model")
  })

  it("breaks the walk when the message field is not a string", () => {
    // error.message is a number -> typeof check fails -> break, inner null.
    const raw = JSON.stringify({ error: { message: 123 } })
    const r = parseLlmError(raw)
    expect(r.innerMessage).toBeNull()
    expect(r.title).toBe("Agent run failed")
  })

  it("breaks the walk when the message field is an empty string", () => {
    // length === 0 -> the `msg.length > 0` guard fails -> break.
    const raw = JSON.stringify({ error: { message: "" } })
    const r = parseLlmError(raw)
    expect(r.innerMessage).toBeNull()
  })

  it("does not enter the JSON branch when input does not start with '{'", () => {
    // Non-brace input: loop breaks immediately, no embedded-regex path,
    // candidate stays === stripped -> inner null, generic fallback.
    const r = parseLlmError("the model exploded unexpectedly")
    expect(r.innerMessage).toBeNull()
    expect(r.title).toBe("Agent run failed")
    expect(r.body).toBe("Open technical details to see the full error.")
  })

  it("stops peeling once a layer's message is plain text (not JSON)", () => {
    // One layer deep; the message is plain text -> next iteration trimmed
    // does not start with '{' -> break. Inner is that plain text.
    const raw = JSON.stringify({ error: { message: "Provider rejected the request: bad request" } })
    const r = parseLlmError(raw)
    expect(r.innerMessage).toBe("Provider rejected the request: bad request")
  })
})

describe("extractInnerMessage (via parseLlmError) - malformed JSON regex salvage", () => {
  it("salvages an embedded \"message\":\"...\" from non-parseable JSON", () => {
    // Starts with '{' so JSON.parse is attempted; trailing garbage makes it
    // throw, so the regex catch path runs and pulls the message out.
    const raw = '{"error":{"message":"timed out waiting for model"}} <<garbage'
    const r = parseLlmError(raw)
    expect(r.innerMessage).toBe("timed out waiting for model")
    expect(r.title).toBe("Model request timed out")
  })

  it("unescapes \\\" and \\n inside a salvaged message", () => {
    // Invalid JSON (trailing comma) forces the catch; the embedded message
    // contains escaped quote and newline sequences that get unescaped.
    const raw = '{"error":{"message":"line one\\nsays \\"hi\\" now",},}'
    const r = parseLlmError(raw)
    expect(r.innerMessage).toBe('line one\nsays "hi" now')
  })

  it("leaves candidate unchanged when broken JSON has no message field", () => {
    // JSON.parse throws, regex finds nothing -> candidate === stripped ->
    // inner null.
    const raw = "{not valid json and no msg field"
    const r = parseLlmError(raw)
    expect(r.innerMessage).toBeNull()
    expect(r.title).toBe("Agent run failed")
  })
})

describe("extractInnerMessage (via parseLlmError) - AnthropicException peel", () => {
  it("peels a nested AnthropicException JSON to its provider message", () => {
    // The first layer's message is a string containing an AnthropicException
    // blob; the second peel pass extracts the deepest provider message.
    const aeBlob = JSON.stringify({
      error: { type: "invalid_request_error", message: "must end with a user message" },
    })
    const layer1 = JSON.stringify({
      error: { message: `litellm.BadRequestError: AnthropicException - ${aeBlob}` },
    })
    const raw = `LiteLLM request failed (400): ${layer1}`
    const r = parseLlmError(raw)
    expect(r.innerMessage).toBe("must end with a user message")
    expect(r.title).toBe("Model rejected JSON-mode prefill")
  })

  it("keeps the candidate when the AnthropicException blob is itself invalid JSON", () => {
    // AnthropicException regex matches greedily to the last '}', but the
    // captured text is not valid JSON -> the peel try/catch keeps candidate.
    const layer1 = JSON.stringify({
      error: { message: "AnthropicException - {invalid json here}" },
    })
    const raw = `LiteLLM request failed (500): ${layer1}`
    const r = parseLlmError(raw)
    // candidate is the layer-1 message text, unchanged by the AE peel.
    expect(r.innerMessage).toBe("AnthropicException - {invalid json here}")
  })

  it("keeps the candidate when the AnthropicException JSON lacks error.message", () => {
    // Valid JSON in the AE blob, but no error.message string -> candidate kept.
    const aeBlob = JSON.stringify({ error: { type: "overloaded_error" } })
    const layer1 = JSON.stringify({
      error: { message: `AnthropicException - ${aeBlob}` },
    })
    const raw = `LiteLLM request failed (529): ${layer1}`
    const r = parseLlmError(raw)
    expect(r.innerMessage).toBe(`AnthropicException - ${aeBlob}`)
  })
})

describe("parseLlmError - classification branches (order matters)", () => {
  const expectTitle = (probe: string, title: string) => {
    const r = parseLlmError(probe)
    expect(r.title, `probe=${probe}`).toBe(title)
    return r
  }

  it("classifies the assistant-message-prefill rejection", () => {
    const r = expectTitle(
      "This model does not support assistant message prefill.",
      "Model rejected JSON-mode prefill",
    )
    expect(r.body).toContain("model-capabilities.ts")
  })

  it("classifies via the 'must end with a user message' alias", () => {
    expectTitle(
      "The conversation must end with a user message.",
      "Model rejected JSON-mode prefill",
    )
  })

  it("classifies a deprecated temperature parameter", () => {
    const r = expectTitle(
      "temperature is deprecated for this model",
      "Model rejected a sampling parameter",
    )
    expect(r.body).toContain("FORBIDDEN_SAMPLING")
  })

  it("classifies a not-supported temperature parameter", () => {
    expectTitle(
      "temperature is not supported by this model",
      "Model rejected a sampling parameter",
    )
  })

  it("does NOT classify temperature alone without deprecated/not-supported", () => {
    // 'temperature' present but neither qualifier -> falls through. The
    // word 'temperature' contains no other trigger, so generic fallback.
    const r = parseLlmError("temperature was set to 0.7")
    expect(r.title).toBe("Agent run failed")
  })

  it("classifies an invalid model id", () => {
    expectTitle("invalid model: gpt-99", "Unknown model")
  })

  it("classifies 'model not found'", () => {
    expectTitle("model not found in registry", "Unknown model")
  })

  it("classifies 'invalid model name passed'", () => {
    expectTitle("LiteLLM: invalid model name passed in", "Unknown model")
  })

  it("classifies a rate-limit (text)", () => {
    expectTitle("you hit the rate limit", "Provider rate-limited")
  })

  it("classifies a rate-limit via 429", () => {
    expectTitle("HTTP 429 too many requests", "Provider rate-limited")
  })

  it("classifies a rate-limit via rate_limit token", () => {
    expectTitle("error code: rate_limit_error", "Provider rate-limited")
  })

  it("classifies a timeout (timeout token)", () => {
    expectTitle("request timeout after 60s", "Model request timed out")
  })

  it("classifies a timeout (timed out token)", () => {
    expectTitle("the model timed out", "Model request timed out")
  })

  it("classifies a JSON parse failure", () => {
    expectTitle("failed to parse json from model output", "Couldn't parse the model's reply")
  })

  it("classifies a semantic_loop break", () => {
    expectTitle("run aborted: semantic_loop detected", "Agent stuck in semantic loop")
  })

  it("classifies the 'escalation exhausted' alias", () => {
    expectTitle("escalation exhausted, no progress", "Agent stuck in semantic loop")
  })

  it("classifies a parse_loop", () => {
    expectTitle("parse_loop: three failed think replies", "Agent stuck on JSON parse failures")
  })

  it("classifies an action_loop", () => {
    expectTitle("action_loop: same tool same error", "Agent stuck retrying the same action")
  })

  it("classifies the chain_loop alias", () => {
    expectTitle("chain_loop guard tripped", "Agent stuck retrying the same action")
  })

  it("classifies an unavailable local workstation (needs both tokens)", () => {
    expectTitle(
      "the workstation is currently unavailable",
      "Local workstation unavailable",
    )
  })

  it("does NOT classify workstation when 'unavailable' is missing", () => {
    // Only 'workstation' present -> condition needs both -> falls through.
    const r = parseLlmError("workstation queue is busy")
    expect(r.title).toBe("Agent run failed")
  })

  it("classifies a generic 400 and uses inner message as body when available", () => {
    const raw = JSON.stringify({ error: { message: "missing required field 'foo' (400)" } })
    const r = parseLlmError(raw)
    expect(r.title).toBe("Provider rejected the request")
    // inner is non-null -> body is the inner message.
    expect(r.body).toBe("missing required field 'foo' (400)")
    expect(r.innerMessage).toBe("missing required field 'foo' (400)")
  })

  it("classifies a 400 with the default body when there is no inner message", () => {
    // Plain text containing '400' but not JSON-wrapped -> inner null ->
    // body falls back to the default 400 sentence.
    const r = parseLlmError("server returned 400 unexpectedly")
    expect(r.title).toBe("Provider rejected the request")
    expect(r.body).toBe(
      "The model provider returned a 400. Open technical details to see the exact reason.",
    )
    expect(r.innerMessage).toBeNull()
  })

  it("classifies 'bad request' text into the 400 branch", () => {
    const r = parseLlmError("bad request: malformed body")
    expect(r.title).toBe("Provider rejected the request")
  })
})

describe("parseLlmError - generic fallback body selection", () => {
  it("uses the inner message in the fallback body when present and unclassified", () => {
    // An inner message that hits NO classifier keyword -> generic fallback,
    // body === inner message.
    const raw = JSON.stringify({ error: { message: "something unusual happened upstream" } })
    const r = parseLlmError(raw)
    expect(r.title).toBe("Agent run failed")
    expect(r.body).toBe("something unusual happened upstream")
    expect(r.innerMessage).toBe("something unusual happened upstream")
  })

  it("uses the default fallback body when there is no inner message and no match", () => {
    const r = parseLlmError("totally opaque failure with no keywords")
    expect(r.title).toBe("Agent run failed")
    expect(r.body).toBe("Open technical details to see the full error.")
    expect(r.innerMessage).toBeNull()
  })

  it("classifies using the inner message even when raw text would not match", () => {
    // The outer raw has no keywords, but the extracted inner message does:
    // probe = (inner ?? raw) -> inner drives classification.
    const raw = JSON.stringify({ error: { message: "connection timed out talking to provider" } })
    const r = parseLlmError(raw)
    expect(r.title).toBe("Model request timed out")
    expect(r.innerMessage).toBe("connection timed out talking to provider")
  })

  it("always preserves the untouched raw string", () => {
    const raw = "LiteLLM request failed (429): rate limit hit"
    const r = parseLlmError(raw)
    expect(r.raw).toBe(raw)
    expect(r.title).toBe("Provider rate-limited")
  })
})
