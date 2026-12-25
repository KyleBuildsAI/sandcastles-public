import type { ProviderAction } from "./action-provider.js";
import type { VoiceDecisionData } from "../../contracts/voice-turns.js";

export function normalizeActionUtterance(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, " ").replace(/\s+/g, " ").trim();
}
/** Exact provider-owned phrases work even while every language model is offline.
 * This produces only a decision; the shared executor still applies confirmation,
 * manifest validation, trust rules and audit records. */
export function routeActionUtterance(text: string, actions: ProviderAction[]): VoiceDecisionData | null {
  const normalized = normalizeActionUtterance(text);
  if (!normalized) return null;
  const matches = actions.filter(action => action.utterances?.some(phrase => normalizeActionUtterance(phrase) === normalized));
  if (!matches.length) return null;
  const base = { target_project: null, worker: "codex" as const, prompt: "", risk_level: "low" as const };
  if (matches.length !== 1) return { ...base, intent: "clarify", speech: "That phrase matches more than one available action. Please be more specific.", action: null };
  const action = matches[0];
  if (action.args_schema.required.length) return { ...base, intent: "clarify", speech: "That action needs more information. Please describe the required details.", action: null };
  return { ...base, intent: "action", risk_level: action.read_only && !action.requires_confirmation ? "low" : "high",
    speech: action.description, action: { name: action.name, args: {} } };
}
