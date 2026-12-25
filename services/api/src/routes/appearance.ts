import { Router } from "express";
import { chatCompletion } from "../lib/llm.js";
import { parseLlmJson, JsonParseError } from "../lib/agents/json-parse.js";
import { validateTheme } from "../lib/theme-validate.js";
import { backgroundCatalogText, validateBackground } from "../lib/background-validate.js";

const router = Router();

const SYSTEM_PROMPT = `You design DARK UI color themes for a web dashboard. Given a short mood/style prompt, return a complete, coherent dark theme.

Return ONLY a JSON object (no prose, no markdown fences):
{ "label": "<=40 char name", "accent": "#rrggbb", "tokens": { ...all 17 keys... } }

The 17 token keys (ALL required, each a #rrggbb hex):
- bg: app background, the DARKEST color (very dark).
- bg-raised: slightly lighter than bg (side rails, raised panels).
- surface: cards/panels, a step lighter than bg-raised.
- row: list rows, between surface and elevated.
- hover: hover overlay, slightly lighter than row.
- elevated: elevated controls, a step above surface.
- bubble-user: user chat bubble background (usually equals elevated).
- border: subtle borders (low contrast against surfaces).
- border-strong: stronger dividers (clearly visible).
- code-bg: code block background (usually equals bg or darker).
- text: primary text, the BRIGHTEST color (near-white), high contrast on bg.
- text-bright: a hair dimmer than text.
- text-secondary: secondary text.
- muted: label/muted text; must stay legible (contrast vs bg >= 4.5).
- dim: dimmer helper text.
- meta: the dimmest text/icon color.
- text-strong: emphasized text (usually equals text).

Surfaces from darkest to lightest: bg < bg-raised < surface < row < hover < elevated.
Text from brightest to dimmest: text > text-bright > text-secondary > muted > dim > meta.

Hard rules (a response that breaks any of these is rejected):
1. DARK theme: bg is very dark.
2. text vs bg contrast >= 7:1.
3. muted vs bg contrast >= 4.5:1.
4. accent is a single brand color used for buttons WITH WHITE TEXT, so white text on it must reach >= 4.0:1 contrast. Use deep/saturated accents, never pale or pastel ones.
5. Interpret the prompt for palette/mood (e.g. "calm ocean", "cyberpunk neon", "warm autumn", "forest at dusk"), but always satisfy rules 1-4.`;

router.post("/v1/appearance/generate-theme", async (req, res) => {
  const body = (req.body ?? {}) as { prompt?: unknown };
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) return res.status(400).json({ error: "a prompt is required" });
  if (prompt.length > 300) return res.status(400).json({ error: "prompt must be 300 characters or fewer" });

  let lastReason = "";
  // Two attempts: the second feeds the validation failure back so the model can
  // correct an out-of-gamut or low-contrast first try.
  for (let attempt = 0; attempt < 2; attempt++) {
    const userContent = attempt === 0
      ? `Design a theme for: ${prompt}`
      : `Design a theme for: ${prompt}\n\nYour previous attempt was rejected because: ${lastReason}. Fix exactly that and return valid JSON.`;

    let content: string;
    // The concrete model litellm resolved the "balanced" tier to, surfaced so
    // the client can record real provenance instead of the tier name.
    let resolvedModel = "";
    try {
      const response = await chatCompletion(
        [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userContent },
        ],
        undefined,
        {
          // No jsonMode: its assistant-prefill is rejected by some Anthropic
          // models via litellm. The system prompt demands JSON-only output and
          // parseLlmJson tolerates thinking blocks / fences / prose around it.
          routingContext: { assistantTier: "balanced", context: "theme-generation" },
          maxTokens: 1500,
          temperature: 0.8,
          costContext: "theme-generation",
        },
      );
      content = response.content;
      resolvedModel = response.model;
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "the model call failed" });
    }

    let parsed: unknown;
    try {
      parsed = parseLlmJson(content);
    } catch (err) {
      lastReason = err instanceof JsonParseError ? "the model returned malformed JSON" : (err instanceof Error ? err.message : String(err));
      continue;
    }

    const validation = validateTheme(parsed);
    if (validation.ok) return res.json({ ...validation.theme, model: resolvedModel });
    lastReason = validation.reason;
  }

  return res.status(422).json({ error: `could not generate a valid theme: ${lastReason}. Try rephrasing your prompt.` });
});

// ---- Animated background generation ----
// The model SELECTS one of the 10 engines and TUNES params; it never returns
// colors or code. The result is clamped by validateBackground (same ranges as
// the dashboard engines) and an out-of-allowlist engine is keyword-routed, so
// the output is exactly as safe as moving the sliders by hand.
const BG_SYSTEM_PROMPT = `You choose an animated background for a dashboard from a fixed catalog of 10 engines and tune its parameters to match a mood. You NEVER write code and NEVER return colors - the background always derives its palette from the live theme, so you only pick an engine and set numeric/enum params plus two globals.

Return ONLY a JSON object (no prose, no markdown fences):
{ "engine": "<one of the 10 keys>", "params": { ...only that engine's params... }, "intensity": <0..1>, "speed": <0..1>, "label": "<<=40 char name>", "rationale": "<one short sentence>" }

The 10 engines (key: concept; params with ranges and defaults):
${backgroundCatalogText()}

Rules:
1. engine MUST be exactly one of the 10 keys above.
2. params: include only that engine's params; numbers within their range; enums one of the listed options.
3. Pick the engine whose concept best matches the vibe; push params toward the mood (denser/faster for energetic, sparse/slow for calm).
4. Keep intensity low (0.3-0.5) unless the user explicitly asks for bold/vivid (then up to ~0.65). Keep speed gentle (0.2-0.5) unless they ask for fast.
5. label is a short human name for the look.`;

router.post("/v1/appearance/generate-background", async (req, res) => {
  const body = (req.body ?? {}) as { prompt?: unknown };
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) return res.status(400).json({ error: "a prompt is required" });
  if (prompt.length > 300) return res.status(400).json({ error: "prompt must be 300 characters or fewer" });

  let lastReason = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const userContent = attempt === 0
      ? `Design a background for: ${prompt}`
      : `Design a background for: ${prompt}\n\nYour previous reply could not be parsed (${lastReason}). Return ONLY the JSON object.`;
    let content = "";
    let resolvedModel = "";
    try {
      const response = await chatCompletion(
        [{ role: "system", content: BG_SYSTEM_PROMPT }, { role: "user", content: userContent }],
        undefined,
        { routingContext: { assistantTier: "balanced", context: "background-generation" }, maxTokens: 600, temperature: 0.7, costContext: "background-generation" },
      );
      content = response.content;
      resolvedModel = response.model;
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "the model call failed" });
    }
    let parsed: unknown;
    try {
      parsed = parseLlmJson(content);
    } catch (err) {
      lastReason = err instanceof JsonParseError ? "the model returned malformed JSON" : (err instanceof Error ? err.message : String(err));
      continue;
    }
    // validateBackground always yields a safe, clamped result (keyword-routes a
    // bad engine and fills defaults), so a parse success is a success.
    const value = validateBackground(parsed, prompt, prompt);
    return res.json({ ...value, model: resolvedModel });
  }
  return res.status(422).json({ error: `could not generate a background: ${lastReason}. Try rephrasing your prompt.` });
});

export default router;
