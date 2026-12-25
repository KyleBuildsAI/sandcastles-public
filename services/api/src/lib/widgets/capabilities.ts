import type { WidgetManifest } from "../../types/index.js";

/**
 * SAFE tier: read-only, no-side-effect tools an agentic widget may ALWAYS use.
 * The hard-limit categories (money/deletion/messaging/...) are enforced only at
 * planner time, NOT inside executeTool, so the tool SET handed to a widget loop
 * is the security boundary. Every name here exists in TOOL_DEFINITIONS and has
 * no side effect beyond reading public/own data.
 */
export const SAFE_WIDGET_TOOLS: readonly string[] = [
  "web_search",
  "web_fetch",
  "memory_search",
  "recall_search",
  "get_current_datetime",
  "get_user_location",
  "image_search",
];

/**
 * PRIVILEGED tier: write/send/private-read tools a widget may use ONLY after a
 * human explicitly grants them for that widget (widgets.privileged_approved).
 * These have real effects or expose private data, so authorization is a
 * per-widget human decision recorded at approval time. Tools in NEITHER tier
 * are FORBIDDEN for widgets entirely - even with approval - because they can
 * escalate or do unbounded damage (code_execute, postgres_query,
 * calendar_delete_event, widget_synthesize, ...).
 */
export const PRIVILEGED_WIDGET_TOOLS: readonly string[] = [
  "file_read",
  "file_write",
  "file_list",
  "calendar_list_events",
  "calendar_create_event",
  "calendar_update_event",
  "email_list_unread",
  "email_read",
  "email_search",
  "email_send",
  "email_reply",
  "skill_load",
  "skill_resource",
  "telegram_send_message",
  "image_generate",
  "doc_create",
  "sheet_create",
  "transcribe_audio",
];

function declaredCapabilities(manifest: WidgetManifest | undefined): string[] {
  return manifest?.capabilities?.map((c) => c.tool) ?? [];
}

function dedupe(names: string[]): string[] {
  return [...new Set(names)];
}

/** Declared capabilities in the SAFE allowlist. */
export function safeCapabilityNames(manifest: WidgetManifest | undefined): string[] {
  return dedupe(declaredCapabilities(manifest).filter((n) => SAFE_WIDGET_TOOLS.includes(n)));
}

/** Declared capabilities NOT in the SAFE allowlist (i.e. privileged + forbidden). */
export function unsafeCapabilityNames(manifest: WidgetManifest | undefined): string[] {
  return dedupe(declaredCapabilities(manifest).filter((n) => !SAFE_WIDGET_TOOLS.includes(n)));
}

/** Declared capabilities in the PRIVILEGED tier (need an explicit human grant). */
export function privilegedCapabilityNames(manifest: WidgetManifest | undefined): string[] {
  return dedupe(declaredCapabilities(manifest).filter((n) => PRIVILEGED_WIDGET_TOOLS.includes(n)));
}

/** Declared capabilities that are neither SAFE nor PRIVILEGED: never allowed. */
export function forbiddenCapabilityNames(manifest: WidgetManifest | undefined): string[] {
  return dedupe(
    declaredCapabilities(manifest).filter(
      (n) => !SAFE_WIDGET_TOOLS.includes(n) && !PRIVILEGED_WIDGET_TOOLS.includes(n),
    ),
  );
}

/**
 * The tool names a widget's agent loop may actually call: every declared SAFE
 * capability, plus declared PRIVILEGED capabilities the human granted via
 * privilegedApproved. FORBIDDEN capabilities can never be included; a name in
 * privilegedApproved that is not a declared PRIVILEGED capability is ignored.
 */
export function allowedToolNames(
  manifest: WidgetManifest | undefined,
  privilegedApproved: string[],
): string[] {
  const safe = safeCapabilityNames(manifest);
  const granted = privilegedCapabilityNames(manifest).filter((n) => privilegedApproved.includes(n));
  return dedupe([...safe, ...granted]);
}
