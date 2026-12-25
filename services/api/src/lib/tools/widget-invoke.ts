import { query } from "../db.js";
import { chatCompletion } from "../llm.js";
import { allowedToolNames } from "../widgets/capabilities.js";
import type { ToolInput, ToolContext } from "./registry.js";
import type { WidgetManifest } from "../../types/index.js";

interface WidgetRow {
  id: string;
  name: string;
  state: { data?: Record<string, unknown> } & Record<string, unknown>;
  manifest: WidgetManifest;
  enabled: boolean;
  privileged_approved: string[];
}

type InvokeResult = { success: boolean; result: string; error?: string };

// Built-in tool the widget agent loop uses to persist results into ITS OWN
// state. It is scoped to the current widget (the row id is captured in the
// onToolCall closure); it is never a registry tool and takes no slug/id, so one
// widget can never write another's state.
const WIDGET_STATE_UPDATE_DEF = {
  type: "function" as const,
  function: {
    name: "widget_state_update",
    description:
      "Persist results into THIS widget's own state so the UI can show them. Pass `updates`: a flat object of fields to set (read by the widget UI via {{state.<key>}} placeholders).",
    parameters: {
      type: "object",
      properties: {
        updates: {
          type: "object",
          description: 'Flat object of state fields to set, e.g. {"headlines":["..."],"refreshed_at":"..."}.',
          additionalProperties: true,
        },
      },
      required: ["updates"],
    },
  },
};

/**
 * Run an agentic widget: a bounded LLM loop scoped to the widget's allowed
 * tools - every SAFE capability plus any PRIVILEGED capability a human granted
 * this widget (widgets.privileged_approved). The loop may also write ONLY this
 * widget's state via widget_state_update. The tool set handed to the model is
 * restricted to that allowed set, and onToolCall refuses anything outside it, so
 * a widget can never reach a FORBIDDEN tool. executeTool is reached via dynamic
 * import to avoid a registry import cycle.
 */
async function runBehaviorWidget(
  widget: WidgetRow,
  slug: string,
  input: ToolInput,
  context: ToolContext
): Promise<InvokeResult> {
  const behavior = widget.manifest.behavior;
  if (!behavior) return { success: false, result: "", error: "widget has no behavior" };

  const { TOOL_DEFINITIONS, executeTool } = await import("./registry.js");
  // SAFE capabilities plus any PRIVILEGED capabilities a human granted this
  // widget. FORBIDDEN tools can never enter this set.
  const allowed = allowedToolNames(widget.manifest, widget.privileged_approved ?? []);
  const tools = [
    ...allowed.map((n) => TOOL_DEFINITIONS[n]).filter((d): d is (typeof TOOL_DEFINITIONS)[string] => d !== undefined),
    WIDGET_STATE_UPDATE_DEF,
  ];

  const workspaceDir = context.workspaceDir || process.env.WORKSPACE_DIR || "/workspace";
  let stateData: Record<string, unknown> = (widget.state?.data as Record<string, unknown> | undefined) ?? {};
  let wrote = false;

  const onToolCall = async (name: string, args: Record<string, unknown>): Promise<string> => {
    if (name === "widget_state_update") {
      const raw = args.updates;
      const updates = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : args;
      stateData = { ...stateData, ...updates };
      await query(
        "UPDATE widgets SET state = jsonb_set(state, '{data}', $1::jsonb, true), updated_at = NOW() WHERE id = $2",
        [JSON.stringify(stateData), widget.id]
      );
      wrote = true;
      return `state updated: ${Object.keys(updates).join(", ") || "(none)"}`;
    }
    // Defense in depth: even though only allowed tools are handed to the model,
    // refuse anything outside the widget's vetted set before touching executeTool.
    if (!allowed.includes(name)) {
      return `Error: tool '${name}' is not permitted for this widget`;
    }
    const r = await executeTool(name, args, { assistantId: "system", workspaceDir, bypassPermissions: true });
    return r.success ? r.result : `Error: ${r.error ?? "tool failed"}`;
  };

  const system =
    `${behavior.instructions}\n\n` +
    `You are running as the "${widget.name}" widget. Your current state is:\n${JSON.stringify(stateData)}\n\n` +
    `When you have results the UI should display, call widget_state_update with the fields to set ` +
    `(the widget UI reads them via {{state.<key>}} placeholders). Keep it concise.`;
  const user = Object.keys(input).length ? `Invoked with input: ${JSON.stringify(input)}` : "Invoked. Refresh the widget.";

  try {
    const resp = await chatCompletion(
      [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      behavior.model,
      {
        tools,
        onToolCall,
        maxTokens: behavior.maxTokens ?? 2048,
        temperature: behavior.temperature,
        costContext: `widget-invoke:${slug}`,
        routingContext: { assistantTier: "balanced", context: `widget-invoke:${slug}` },
      }
    );
    return { success: true, result: resp.content || (wrote ? "Widget updated its state." : "Widget ran.") };
  } catch (err) {
    return { success: false, result: "", error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Invoke a widget by slug. Validates required inputs, then either:
 *  - (agentic) runs a bounded safe agent loop if manifest.behavior.instructions
 *    is set, or
 *  - (static) shallow-merges the inputs into state.data and persists.
 *
 * Writes widget state ONLY; it does not touch the session-prompt snapshot, so it
 * is not subject to the invalidateSessionPrompt frozen-snapshot guard. Returns
 * the same shape as dispatchTool so executeTool can log it uniformly.
 */
export async function invokeWidget(slug: string, input: ToolInput, context: ToolContext): Promise<InvokeResult> {
  const r = await query<WidgetRow>(
    "SELECT id, name, state, manifest, enabled, privileged_approved FROM widgets WHERE slug = $1",
    [slug]
  );
  if (r.rows.length === 0) {
    return { success: false, result: "", error: `Widget '${slug}' not found` };
  }
  const widget = r.rows[0];
  if (!widget.enabled) {
    return { success: false, result: "", error: `Widget '${slug}' is disabled` };
  }

  const required = widget.manifest?.inputs?.required ?? [];
  for (const key of required) {
    if (!(key in input)) {
      return { success: false, result: "", error: `Missing required input: ${key}` };
    }
  }

  // Agentic widget: run the bounded safe agent loop.
  if (widget.manifest?.behavior?.instructions) {
    return runBehaviorWidget(widget, slug, input, context);
  }

  // Static widget: shallow-merge inputs into state.data.
  const prevData = (widget.state?.data as Record<string, unknown> | undefined) ?? {};
  const merged = { ...prevData, ...input };
  await query(
    "UPDATE widgets SET state = jsonb_set(state, '{data}', $1::jsonb, true), updated_at = NOW() WHERE id = $2",
    [JSON.stringify(merged), widget.id]
  );

  const keys = Object.keys(merged);
  return {
    success: true,
    result: `Widget '${slug}' state updated. Current keys: ${keys.length ? keys.join(", ") : "(none)"}`,
  };
}
