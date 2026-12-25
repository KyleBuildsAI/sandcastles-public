import type { WidgetInputsSchema, WidgetManifest, WidgetTier } from "../../types/index.js";

/** Narrow an unknown value to a plain object (not array, not null). */
export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Normalize whatever the caller sends (a route body, or the Widget Synthesizer's
 * LLM output) into a valid WidgetManifest. This is the single boundary that keeps
 * `manifest.inputs` well-formed before it is copied into tools.config (where
 * getToolDefinitions reads it), so a malformed payload can never produce an
 * invalid synthesized tool definition. Shared by routes/widgets.ts and
 * lib/widgets/synthesizer.ts so the two never drift.
 */
export function coerceManifest(raw: unknown, tier: WidgetTier): WidgetManifest {
  const manifest = asRecord(raw);
  const inputsRec = asRecord(manifest.inputs);
  const required = Array.isArray(inputsRec.required)
    ? inputsRec.required.filter((x): x is string => typeof x === "string")
    : undefined;
  const inputs: WidgetInputsSchema = {
    type: "object",
    properties: asRecord(inputsRec.properties),
    ...(required ? { required } : {}),
  };
  const capabilities = Array.isArray(manifest.capabilities)
    ? manifest.capabilities
        .map((c) => asRecord(c))
        .filter((c) => typeof c.tool === "string")
        .map((c) => ({
          tool: c.tool as string,
          note: typeof c.note === "string" ? c.note : undefined,
        }))
    : undefined;
  // Phase 3: preserve a behavior block if it carries non-empty instructions.
  // Without this, coerceManifest would silently drop the field (it only returns
  // tier/inputs/capabilities), so every agentic widget would lose its behavior.
  const behaviorRec = asRecord(manifest.behavior);
  const behavior =
    typeof behaviorRec.instructions === "string" && behaviorRec.instructions.trim() !== ""
      ? {
          instructions: behaviorRec.instructions,
          ...(typeof behaviorRec.model === "string" ? { model: behaviorRec.model } : {}),
          ...(typeof behaviorRec.temperature === "number" ? { temperature: behaviorRec.temperature } : {}),
          ...(typeof behaviorRec.maxTokens === "number" ? { maxTokens: Math.floor(behaviorRec.maxTokens) } : {}),
        }
      : undefined;
  return {
    tier,
    inputs,
    capabilities,
    ...(behavior ? { behavior } : {}),
    ...(manifest.raw_html === true ? { raw_html: true } : {}),
  };
}
