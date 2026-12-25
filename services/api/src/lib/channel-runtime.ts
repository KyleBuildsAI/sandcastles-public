/**
 * Channel runtime status - a tiny in-process registry the bridges report into
 * so the Channels page can show whether a bridge is ACTUALLY connected right
 * now (not just whether its token is configured). Reset on every API restart,
 * which is the correct semantics: a bridge is only "connected" if the current
 * process actually brought it up.
 */
export type RuntimeState = "connected" | "connecting" | "stopped" | "failed";

export interface ChannelRuntime {
  state: RuntimeState;
  detail: string;        // e.g. "@SandCastles_bot" or the failure reason
  since: string;         // ISO timestamp of the last state change
}

const registry = new Map<string, ChannelRuntime>();

export function setChannelRuntime(id: string, state: RuntimeState, detail = ""): void {
  registry.set(id, { state, detail, since: new Date().toISOString() });
}

export function getChannelRuntime(id: string): ChannelRuntime | null {
  return registry.get(id) ?? null;
}
