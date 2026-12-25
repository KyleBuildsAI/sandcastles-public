import { HARD_LIMIT_PATTERNS } from "../security/hard-limits.js";

export type CliWorker = "codex" | "claude";

export function requiresJobConfirmation(text: string, risk: string): boolean {
  return risk !== "low" || HARD_LIMIT_PATTERNS.some(({ rx }) => rx.test(text))
    || /\b(delete|remove|erase|wipe|drop|shutdown|shut down|reboot|restart|deploy|publish|purchase|buy|transfer|wake)\b|\bgit\s+push\b/i.test(text)
    || BROAD_REWRITE.test(text);
}

// Rewriting a whole system is a large job however the model rates its risk, so the owner confirms it first.
const BROAD_REWRITE = /\b(?:rewrite|redo|overhaul|rearchitect|re-architect|refactor|rebuild|migrate)\b.{0,40}\b(?:whole|entire|all|every|full)\b|\b(?:whole|entire|full)\b.{0,40}\b(?:rewrite|overhaul|refactor|rebuild|migration)\b/i;

export function selectCliWorker(text: string, projectDefault?: CliWorker): CliWorker {
  if (/\b(?:don't|do not|never|not)\s+(?:use\s+)?claude\b/i.test(text)) return "codex";
  if (/\b(?:use|using|with|ask|have)\s+codex\b/i.test(text)) return "codex";
  if (/\b(?:use|using|with|ask|have)\s+claude(?:\s+code)?\b/i.test(text)) return "claude";
  return projectDefault ?? "codex";
}

export function cliCommand(worker: CliWorker, budget: number): string[] {
  if (worker === "codex") return [
    "codex", "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules",
    "--sandbox", "workspace-write", "-c", 'approval_policy="never"',
    "-c", "sandbox_workspace_write.network_access=false", "--color", "never", "-",
  ];
  return [
    "claude", "-p", "--output-format", "stream-json", "--verbose",
    "--restricted", "--safe-mode", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--permission-mode", "acceptEdits", "--permission-prompts", "none",
    "--tools", "Read,Edit,Write,Glob,Grep", "--no-session-persistence",
    "--max-budget-usd", budget.toFixed(6),
  ];
}

export interface CliResult {
  text: string;
  cost: number | null;
  usage: Record<string, unknown>;
  failed: boolean;
}

export function parseCliEvent(worker: CliWorker, line: string, current: CliResult): CliResult {
  let event: Record<string, any>;
  try { event = JSON.parse(line); } catch { return current; }
  if (worker === "codex") {
    if (event.type === "item.completed" && event.item?.type === "agent_message")
      current.text = String(event.item.text ?? "");
    if (event.type === "turn.completed") current.usage = event.usage ?? {};
    if (event.type === "turn.failed" || event.type === "error") current.failed = true;
  } else if (event.type === "result") {
    current.text = typeof event.result === "string" ? event.result : "";
    current.failed = event.is_error === true || (typeof event.subtype === "string" && event.subtype !== "success");
    current.usage = event.usage && typeof event.usage === "object" ? event.usage : {};
    if (typeof event.total_cost_usd === "number" && Number.isFinite(event.total_cost_usd) && event.total_cost_usd >= 0)
      current.cost = event.total_cost_usd;
  }
  return current;
}
