/**
 * Tool-call hook pipeline (infra only - Phase 1).
 *
 * A thin pre/post middleware layer used by executeTool (lib/tools/registry.ts).
 * Pre-hooks run before dispatch in registration (insertion) order; the first
 * that returns `deny` short-circuits and is returned, while `continue` results
 * thread any mutated input - and the resolved dispatch `handler` - forward.
 * Post-hooks fold the ToolOutput in registration order. executeTool remains the
 * sole owner of timing, tool_executions logging, and dispatch; hooks only
 * gate / mutate.
 *
 * Phase 1 registers exactly one built-in pre-hook (the per-assistant permission
 * gate, defined in registry.ts) and zero post-hooks, so behavior is unchanged.
 */
import type { ToolInput, ToolContext, ToolOutput } from "./registry.js";

export type PreHookResult =
  | { action: "continue"; input?: ToolInput; handler?: string }
  | { action: "deny"; output: { success: false; result: string; error: string } };

export type PreToolHook = (
  toolName: string,
  input: ToolInput,
  context: ToolContext,
) => Promise<PreHookResult>;

export type PostToolHook = (
  toolName: string,
  input: ToolInput,
  context: ToolContext,
  output: ToolOutput,
) => Promise<ToolOutput>;

// Registration order is insertion order (stable).
const preHooks: PreToolHook[] = [];
const postHooks: PostToolHook[] = [];

export function registerPreHook(hook: PreToolHook): void {
  preHooks.push(hook);
}

export function registerPostHook(hook: PostToolHook): void {
  postHooks.push(hook);
}

/**
 * Run pre-hooks in registration order. The first `deny` short-circuits and is
 * returned unchanged. Otherwise `input` mutations and the resolved `handler`
 * are threaded forward, and the final `continue` (carrying the final input +
 * handler) is returned.
 */
export async function runPreHooks(
  toolName: string,
  input: ToolInput,
  context: ToolContext,
): Promise<PreHookResult> {
  let currentInput = input;
  let handler: string | undefined;
  for (const hook of preHooks) {
    const result = await hook(toolName, currentInput, context);
    if (result.action === "deny") return result;
    if (result.input !== undefined) currentInput = result.input;
    if (result.handler !== undefined) handler = result.handler;
  }
  return { action: "continue", input: currentInput, handler };
}

/** Fold the tool output through each post-hook in registration order. */
export async function runPostHooks(
  toolName: string,
  input: ToolInput,
  context: ToolContext,
  output: ToolOutput,
): Promise<ToolOutput> {
  let current = output;
  for (const hook of postHooks) {
    current = await hook(toolName, input, context, current);
  }
  return current;
}

/** Test-only: clear the registry between cases. */
export const _testing = {
  reset(): void {
    preHooks.length = 0;
    postHooks.length = 0;
  },
};
