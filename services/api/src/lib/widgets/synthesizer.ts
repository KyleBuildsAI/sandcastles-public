// MUST NOT call invalidateSessionPrompt: the Widget Synthesizer is an autonomous
// writer (it lands a widgets row + seeds a widget_<slug> tool on approval), but
// it writes widget/candidate rows and tool grants only, never the frozen
// session-prompt snapshot. Adding an invalidateSessionPrompt call here would
// violate the Prompt-1 frozen-snapshot pattern. See
// scripts/check-no-invalidate-count.sh.

import pool, { query } from "../db.js";
import { chatCompletion } from "../llm.js";
import { parseLlmJson, JsonParseError } from "../agents/json-parse.js";
import { validateVisualArtifact } from "../tools/emit-visual.js";
import { isValidSlug } from "../validation.js";
import { coerceManifest } from "./manifest.js";
import { seedWidgetTool } from "./seed.js";
import { renderWidgetHtml } from "./render.js";
import { forbiddenCapabilityNames, privilegedCapabilityNames } from "./capabilities.js";
import { logEvent } from "../observability/logger.js";
import type { WidgetManifest } from "../../types/index.js";

export interface GeneratedWidget {
  name: string;
  slug: string;
  description: string;
  ui_html: string;
  manifest: WidgetManifest;
  initial_state: Record<string, unknown>;
}

export interface SelfTestResult {
  check: string;
  pass: boolean;
  reason: string;
}

const SYSTEM_PROMPT = `You author SandCastles widgets: self-contained mini-app UIs.
Return ONE JSON object and nothing else, with exactly these keys:
  name, slug, description, tier, ui_html, manifest, initial_state.

tier is "A" or "C":
- "A" (default): a STATIC card in a no-JavaScript sandbox. Use for trackers, counters,
  dashboards, reference cards. NO <script>.
- "C": an INTERACTIVE page in a scripts-enabled, isolated (null-origin) iframe. Use ONLY
  when the widget needs client-side interactivity (a calculator, a small game, an
  interactive chart, a live form). Inline <script> IS allowed; the widget's data is in
  window.__widget_state__. It is self-contained client JS: it CANNOT call the SandCastles
  API or read app data. External <script src>/stylesheets/http:// are never allowed.

ui_html (the widget's HTML; tier A is a no-JS sandbox, tier C runs inline scripts):
- A single self-contained HTML fragment: body content only, no <html>/<head>/<body> wrapper.
- Inline CSS only: a <style>...</style> block or style="" attributes. For tier "A" NO <script>
  (inert in the sandbox); for tier "C" inline <script> is allowed. NO external resources in
  either tier (<script src>, <link rel=stylesheet>, http:// or javascript: URLs). Images must
  be https:// or data: URIs.
- Dark theme: background #0f0f0f, text #e4e4e7, accents #4DD0E1 (cyan) and #D4A574 (sand),
  success #7FE3A5. Rounded corners, generous padding, system-ui font.
- To display live state, use {{state.KEY}} placeholders (for example {{state.streak}} or
  {{state.habit_name}}); the server substitutes them from Postgres before rendering. Use the
  same keys you put in initial_state.
- Keep it under 50 KB.

manifest must be: { "tier": "A", "inputs": <JSON-Schema object>, "capabilities": [...], "behavior": {...} }
  inputs describes the fields the widget's invoke() action accepts and that mutate its state:
  { "type": "object", "properties": { "<field>": { "type": "...", "description": "..." } },
    "required": [ ... ] }
  Choose inputs that change the widget's state (for example {"completed":{"type":"boolean"}}).

  capabilities (optional): tools the widget may call when invoked, e.g. [{ "tool": "web_search" }].
  Read-only tools are always allowed: web_search, web_fetch, memory_search, recall_search,
  get_current_datetime, get_user_location, image_search. Privileged tools (email_send, file_write,
  calendar_create_event, telegram_send_message, doc_create, image_generate, etc.) are allowed but
  require the user's explicit approval, so request them ONLY when the widget genuinely needs them, and
  the minimum set. Never request code_execute, postgres_query, deletion, or widget_synthesize: those
  are forbidden and fail review.

  behavior (optional): include ONLY when the widget must fetch or compute something on invoke
  (a news digest, a weather card, a "what should I focus on" card). Shape:
  { "instructions": "<a concise prompt telling the widget agent what to do and which state fields
  to write>" }. The agent runs your capabilities, then calls widget_state_update to set fields the UI
  shows via {{state.<key>}}. For a purely static widget (tracker, counter, checklist) OMIT both
  behavior and capabilities.

initial_state is the starting value of the widget's state (the object that {{state.*}} reads).
slug must be lowercase-hyphenated and match ^[a-z][a-z0-9-]{1,39}$.
Return only the JSON object: no markdown fences, no prose.
CRITICAL OUTPUT FORMAT: respond with ONE raw JSON object and nothing else. Your reply MUST start with the { character and end with the } character. Do NOT wrap it in markdown code fences (no triple-backtick blocks) and do NOT write any explanation, preamble, or text before or after the object.`;

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** Run the four browser-free self-tests on a generated widget. */
export function selfTestWidget(gen: GeneratedWidget): { pass: boolean; results: SelfTestResult[] } {
  const results: SelfTestResult[] = [];

  // (a) Safe-HTML gate (reuses the emit_visual validator: blocks external
  // scripts/stylesheets, http://, javascript:, oversize).
  const v = validateVisualArtifact({ format: "html", content: gen.ui_html || "<div></div>" });
  results.push({ check: "safe_html", pass: v.success, reason: v.success ? "ok" : v.result });

  // (b) Tier A is script-free (sandbox=""); reject inline <script> for Tier A.
  // Tier C runs in a scripts-enabled iframe, so inline scripts are allowed there.
  if (gen.manifest?.tier !== "C") {
    const hasInlineScript = /<script\b/i.test(gen.ui_html);
    results.push({
      check: "no_inline_script",
      pass: !hasInlineScript,
      reason: hasInlineScript ? "ui_html contains a <script> tag (Tier A is script-free; use tier C for interactivity)" : "ok",
    });
  }

  // (c) manifest.inputs is a well-formed object JSON-schema with required subset of properties.
  const inputs = gen.manifest?.inputs;
  const props = inputs?.properties;
  const required = inputs?.required ?? [];
  const propsOk = inputs?.type === "object" && props !== null && typeof props === "object";
  const requiredOk = propsOk && required.every((k) => Object.prototype.hasOwnProperty.call(props, k));
  results.push({
    check: "manifest_inputs",
    pass: Boolean(propsOk && requiredOk),
    reason: !propsOk
      ? "manifest.inputs must be an object schema with a properties map"
      : !requiredOk
        ? "every manifest.inputs.required key must appear in properties"
        : "ok",
  });

  // (d) render templating must not throw against the declared initial state.
  let renderOk = true;
  let renderReason = "ok";
  try {
    renderWidgetHtml(gen.ui_html, { data: gen.initial_state });
  } catch (err) {
    renderOk = false;
    renderReason = err instanceof Error ? err.message : String(err);
  }
  results.push({ check: "render", pass: renderOk, reason: renderReason });

  // (e) no FORBIDDEN capabilities - a widget can never be granted code/SQL exec,
  // deletion, or widget recursion, even with approval. PRIVILEGED capabilities
  // pass self-test; they just require an explicit human grant to be usable.
  const forbidden = forbiddenCapabilityNames(gen.manifest);
  results.push({
    check: "no_forbidden_capabilities",
    pass: forbidden.length === 0,
    reason: forbidden.length === 0 ? "ok" : `forbidden capabilities (never allowed for widgets): ${forbidden.join(", ")}`,
  });

  // (f) a widget that declares capabilities must declare behavior.instructions.
  const caps = gen.manifest?.capabilities ?? [];
  const hasInstructions =
    typeof gen.manifest?.behavior?.instructions === "string" && gen.manifest.behavior.instructions.trim() !== "";
  results.push({
    check: "behavior_present",
    pass: caps.length === 0 || hasInstructions,
    reason: caps.length === 0 || hasInstructions ? "ok" : "a widget with capabilities must include behavior.instructions",
  });

  return { pass: results.every((r) => r.pass), results };
}

/** Pick a slug not already used by a widget or a still-open candidate. */
async function uniqueSlug(base: string): Promise<string> {
  for (let i = 1; i <= 10; i++) {
    const candidate = i === 1 ? base : `${base}-v${i}`;
    const taken = await query(
      `SELECT 1 FROM widgets WHERE slug = $1
       UNION ALL
       SELECT 1 FROM widget_candidates WHERE slug = $1 AND status NOT IN ('approved','rejected')
       LIMIT 1`,
      [candidate]
    );
    if (taken.rows.length === 0) return candidate;
  }
  return `${base}-v11`;
}

/**
 * Generate a Tier A widget from a natural-language prompt, self-test it, and
 * persist it as a candidate. Synchronous: the caller (a tool call or the
 * dashboard) expects the candidate back. On unparseable LLM output nothing is
 * persisted and a clean error is thrown so the caller can retry.
 */
export async function generateWidgetCandidate(prompt: string, opts?: { model?: string }): Promise<{ candidate_id: string; test_passed: boolean }> {
  const trimmed = prompt.trim();
  if (!trimmed) throw new Error("prompt is required");

  const response = await chatCompletion(
    [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: `Build a widget for this request:\n\n${trimmed}` },
    ],
    opts?.model,
    {
      // No jsonMode: its assistant-turn prefill ("{") is rejected by some models
      // via litellm (e.g. claude-sonnet: "does not support assistant message
      // prefill"), which made synthesis model-specific. The system prompt demands
      // a raw JSON object and parseLlmJson tolerates fences / prose / thinking
      // around it, so any enabled chat model can author a widget.
      routingContext: { assistantTier: "frontier", context: "widget-synthesis" },
      maxTokens: 8192,
      temperature: 0.4,
      costContext: "widget-synthesis",
    }
  );

  let parsed: Record<string, unknown>;
  try {
    // parseLlmJson is the defensive net now that jsonMode's prefill is gone: it
    // strips thinking blocks / code fences / surrounding prose and extracts the
    // first balanced {object}, throwing JsonParseError if nothing parses (a garbage
    // reply yields a clean error and NO candidate; self-test is the next net).
    const raw = parseLlmJson(response.content);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("model did not return a JSON object");
    }
    parsed = raw as Record<string, unknown>;
  } catch (err) {
    if (err instanceof JsonParseError) {
      throw new Error("widget generation failed: the model returned malformed JSON (likely truncated). Try a simpler widget.");
    }
    throw err;
  }

  const name = str(parsed.name).trim() || "Untitled Widget";
  let slug = str(parsed.slug).trim().toLowerCase();
  if (!isValidSlug(slug)) {
    slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    if (!isValidSlug(slug)) slug = "widget";
  }
  slug = await uniqueSlug(slug);

  const description = str(parsed.description).trim() || null;
  const uiHtml = str(parsed.ui_html);
  const parsedManifest =
    parsed.manifest && typeof parsed.manifest === "object" && !Array.isArray(parsed.manifest)
      ? (parsed.manifest as Record<string, unknown>)
      : {};
  // The synthesizer produces tier A (static) or C (interactive); B is a
  // scheduling concern, not a render tier, so it is never generated here.
  const tier: "A" | "C" = parsed.tier === "C" || parsedManifest.tier === "C" ? "C" : "A";
  const manifest = coerceManifest(parsed.manifest, tier);
  const initialState =
    parsed.initial_state && typeof parsed.initial_state === "object" && !Array.isArray(parsed.initial_state)
      ? (parsed.initial_state as Record<string, unknown>)
      : {};

  const gen: GeneratedWidget = {
    name,
    slug,
    description: description ?? "",
    ui_html: uiHtml,
    manifest,
    initial_state: initialState,
  };
  const test = selfTestWidget(gen);

  const inserted = await query<{ id: string }>(
    `INSERT INTO widget_candidates
       (name, slug, description, tier, ui_html, manifest, initial_state, source_prompt, test_results, test_passed, status)
     VALUES ($1, $2, $3, $11, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [
      name,
      slug,
      description,
      uiHtml,
      JSON.stringify(manifest),
      JSON.stringify(initialState),
      trimmed,
      JSON.stringify(test.results),
      test.pass,
      test.pass ? "pending_review" : "draft",
      tier,
    ]
  );

  logEvent("info", "widget-synthesis", `Generated widget candidate '${slug}' (test_passed=${test.pass})`, {
    metadata: { slug, test_passed: test.pass, checks: test.results.map((r) => ({ c: r.check, p: r.pass })) },
  });

  return { candidate_id: inserted.rows[0].id, test_passed: test.pass };
}

interface CandidateRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  tier: "A" | "B";
  ui_html: string;
  manifest: WidgetManifest;
  initial_state: Record<string, unknown>;
  status: string;
  kind: string;
  parent_widget_id: string | null;
}

/**
 * Approve a pending_review candidate: materialize it into a real widgets row
 * and seed its invocation tool, in one transaction. Returns the widget id + slug.
 * state is stored as { data: initial_state } so invokeWidget and renderWidgetHtml
 * (which read state.data) see it at the right level.
 */
export async function approveWidgetCandidate(
  id: string,
  approvePrivileged = false,
): Promise<{ widget_id: string; slug: string }> {
  const c = await query<CandidateRow>(
    "SELECT id, name, slug, description, tier, ui_html, manifest, initial_state, status, kind, parent_widget_id FROM widget_candidates WHERE id = $1",
    [id]
  );
  if (c.rows.length === 0) throw new Error("widget candidate not found");
  const cand = c.rows[0];
  if (cand.status !== "pending_review") {
    throw new Error(`candidate is '${cand.status}'; only 'pending_review' candidates can be approved`);
  }

  // Privileged capabilities are granted only when the human explicitly approves
  // them (approve_privileged). Otherwise the widget is materialized with its
  // privileged tools inert (fail-safe); the user can re-approve to grant later.
  const grantedPriv = approvePrivileged ? privilegedCapabilityNames(cand.manifest) : [];

  const stateValue = JSON.stringify({ data: cand.initial_state });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    let widgetId: string;
    if (cand.kind === "revise" && cand.parent_widget_id) {
      // Revision: overwrite the parent widget in place. Only the authored content
      // (name/description/tier/ui_html/manifest) changes and version is bumped;
      // the slug, live state, privileged grants, enabled flag, and the seeded
      // widget_<slug> tool identity are all preserved. tier is included so the
      // widgets.tier column stays consistent with the revised manifest.
      const upd = await client.query<{ id: string }>(
        `UPDATE widgets SET name=$1, description=$2, tier=$3, ui_html=$4, manifest=$5, updated_at=NOW(), version=version+1
         WHERE id=$6 RETURNING id`,
        [cand.name, cand.description, cand.tier, cand.ui_html, JSON.stringify(cand.manifest), cand.parent_widget_id]
      );
      if (upd.rows.length === 0) throw new Error("the widget this revision targets no longer exists");
      widgetId = upd.rows[0].id;
    } else {
      const existing = await client.query<{ enabled: boolean }>(
        "SELECT enabled FROM widgets WHERE slug = $1",
        [cand.slug]
      );
      if (existing.rows.length > 0 && existing.rows[0].enabled) {
        throw new Error(`a widget with slug '${cand.slug}' already exists`);
      } else if (existing.rows.length > 0) {
        // disabled row with this slug -> undelete in place
        const upd = await client.query<{ id: string }>(
          `UPDATE widgets SET name=$1, description=$2, tier=$3, ui_html=$4, manifest=$5, state=$6, privileged_approved=$7, enabled=true, updated_at=NOW()
           WHERE slug=$8 RETURNING id`,
          [cand.name, cand.description, cand.tier, cand.ui_html, JSON.stringify(cand.manifest), stateValue, JSON.stringify(grantedPriv), cand.slug]
        );
        widgetId = upd.rows[0].id;
      } else {
        const ins = await client.query<{ id: string }>(
          `INSERT INTO widgets (name, slug, description, tier, ui_html, manifest, state, privileged_approved, enabled)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true) RETURNING id`,
          [cand.name, cand.slug, cand.description, cand.tier, cand.ui_html, JSON.stringify(cand.manifest), stateValue, JSON.stringify(grantedPriv)]
        );
        widgetId = ins.rows[0].id;
      }
    }

    await seedWidgetTool(client, cand.slug, cand.name, cand.description, cand.manifest);
    await client.query(
      "UPDATE widget_candidates SET status='approved', materialized_widget_id=$1, updated_at=NOW() WHERE id=$2",
      [widgetId, cand.id]
    );
    await client.query("COMMIT");
    return { widget_id: widgetId, slug: cand.slug };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Revise an existing widget by instruction. Seeds the LLM with the widget's
 * current ui_html + manifest, applies the change, self-tests, and persists a
 * candidate with kind='revise' and parent_widget_id set, keeping the parent
 * slug (so uniqueSlug is intentionally NOT called). On approval the candidate
 * overwrites the parent widget in place and bumps its version (see
 * approveWidgetCandidate). Mirrors generateWidgetCandidate; same approval gate.
 */
export async function reviseWidget(
  idOrSlug: string,
  instructions: string,
  opts?: { model?: string },
): Promise<{ candidate_id: string; test_passed: boolean }> {
  const trimmed = instructions.trim();
  if (!trimmed) throw new Error("instructions are required");

  const w = await query<{ id: string; slug: string; name: string; description: string | null; ui_html: string; manifest: WidgetManifest }>(
    "SELECT id, slug, name, description, ui_html, manifest FROM widgets WHERE slug = $1 OR id::text = $1 LIMIT 1",
    [idOrSlug]
  );
  if (w.rows.length === 0) throw new Error("widget not found");
  const widget = w.rows[0];

  const response = await chatCompletion(
    [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content:
          `Revise an existing widget. Return the COMPLETE updated widget as ONE JSON object with the same keys; keep the slug "${widget.slug}".\n\n` +
          `Current name: ${widget.name}\n` +
          `Current ui_html:\n${widget.ui_html}\n\n` +
          `Current manifest:\n${JSON.stringify(widget.manifest)}\n\n` +
          `Apply this change: ${trimmed}`,
      },
    ],
    opts?.model,
    {
      // Same as generateWidgetCandidate: no jsonMode (prefill breaks some models);
      // the system prompt demands raw JSON and parseLlmJson is the defensive net.
      routingContext: { assistantTier: "frontier", context: "widget-synthesis" },
      maxTokens: 8192,
      temperature: 0.4,
      costContext: "widget-synthesis",
    }
  );

  let parsed: Record<string, unknown>;
  try {
    const raw = parseLlmJson(response.content);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("model did not return a JSON object");
    }
    parsed = raw as Record<string, unknown>;
  } catch (err) {
    if (err instanceof JsonParseError) {
      throw new Error("widget revision failed: the model returned malformed JSON (likely truncated). Try a simpler instruction.");
    }
    throw err;
  }

  // The revision keeps the parent's slug + identity; only authored content
  // changes. Fall back to the current values when the model omits a field.
  const name = str(parsed.name).trim() || widget.name;
  const slug = widget.slug;
  const description = str(parsed.description).trim() || widget.description;
  const uiHtml = str(parsed.ui_html);
  const parsedManifest =
    parsed.manifest && typeof parsed.manifest === "object" && !Array.isArray(parsed.manifest)
      ? (parsed.manifest as Record<string, unknown>)
      : {};
  const tier: "A" | "C" = parsed.tier === "C" || parsedManifest.tier === "C" ? "C" : "A";
  const manifest = coerceManifest(parsed.manifest, tier);
  const initialState =
    parsed.initial_state && typeof parsed.initial_state === "object" && !Array.isArray(parsed.initial_state)
      ? (parsed.initial_state as Record<string, unknown>)
      : {};

  const gen: GeneratedWidget = {
    name,
    slug,
    description: description ?? "",
    ui_html: uiHtml,
    manifest,
    initial_state: initialState,
  };
  const test = selfTestWidget(gen);

  const inserted = await query<{ id: string }>(
    `INSERT INTO widget_candidates
       (name, slug, description, tier, ui_html, manifest, initial_state, source_prompt, test_results, test_passed, status, kind, parent_widget_id)
     VALUES ($1, $2, $3, $11, $4, $5, $6, $7, $8, $9, $10, 'revise', $12)
     RETURNING id`,
    [
      name,
      slug,
      description,
      uiHtml,
      JSON.stringify(manifest),
      JSON.stringify(initialState),
      trimmed,
      JSON.stringify(test.results),
      test.pass,
      test.pass ? "pending_review" : "draft",
      tier,
      widget.id,
    ]
  );

  logEvent("info", "widget-synthesis", `Revised widget candidate '${slug}' (kind=revise, test_passed=${test.pass})`, {
    metadata: { slug, kind: "revise", parent_widget_id: widget.id, test_passed: test.pass },
  });

  return { candidate_id: inserted.rows[0].id, test_passed: test.pass };
}

export async function rejectWidgetCandidate(id: string, reason?: string): Promise<void> {
  const r = await query<{ id: string }>(
    "UPDATE widget_candidates SET status='rejected', rejection_reason=$1, updated_at=NOW() WHERE id=$2 RETURNING id",
    [reason ?? null, id]
  );
  if (r.rows.length === 0) throw new Error("widget candidate not found");
}
