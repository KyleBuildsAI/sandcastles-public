/**
 * Renders the "Connected Stack" block injected into every assistant's
 * system prompt: enumerates tools, MCP servers, and spawnable agents
 * the assistant actually has access to right now.
 *
 * Without this block the assistant sees the skills catalog but has
 * no idea which callable tools (web_search, web_fetch, file_*,
 * email_*, calendar_*, code_execute, memory_search, recall_search,
 * skill_load/skill_resource, image generation, transcription, etc.)
 * are wired up - it would have to guess. We list real names from
 * tool_permissions ⨝ tools, assistant_mcp_servers ⨝ mcp_servers,
 * and the agents table so the model can call them confidently.
 *
 * The text format mirrors the skills catalog renderer so the cache
 * key behavior stays predictable (one block per assistant + privacy
 * + skill triple, frozen at session start).
 */
import { query } from "../db.js";

const RULE = "═".repeat(60);

export interface ConnectedStackOpts {
  assistantId: string;
}

export async function renderConnectedStack(opts: ConnectedStackOpts): Promise<string> {
  const [tools, mcps, agents] = await Promise.all([
    listAllowedTools(opts.assistantId),
    listAssistantMcps(opts.assistantId),
    listSpawnableAgents(),
  ]);
  const sections: string[] = [];

  // Header - make the model read this as authoritative, not a hint.
  sections.push(`${RULE}\nCONNECTED STACK\n${RULE}\nThis is the live registry of capabilities you can invoke right now. Trust this list - it's queried from the SandCastles control plane at session start, not from your training data.`);

  // Tools.
  if (tools.length > 0) {
    const lines = tools.map((t) => `  - ${t.name}${t.description ? ` - ${truncate(t.description, 140)}` : ""}`);
    sections.push(`TOOLS (${tools.length} callable)\n${lines.join("\n")}\n\nCall any tool by name with its parameters. If you need a tool's signature you don't see, the harness will reject the call and tell you what's wrong; do not invent tools.`);
  } else {
    sections.push(`TOOLS\n  (none allowed for this assistant - only skill_load and skill_resource if listed in the skills catalog)`);
  }

  // MCP servers.
  if (mcps.length > 0) {
    const lines = mcps.map((m) => `  - ${m.name} [${m.category}] (${m.status})${m.description ? ` - ${truncate(m.description, 140)}` : ""}`);
    sections.push(`MCP SERVERS (${mcps.length} connected)\n${lines.join("\n")}\n\nMCP servers expose their own tools. The harness routes calls to the right server automatically when you call a tool that belongs to one.`);
  } else {
    sections.push(`MCP SERVERS\n  (no MCP servers attached to this assistant - connect one from /mcp in the dashboard)`);
  }

  // Spawnable agents.
  if (agents.length > 0) {
    const lines = agents.slice(0, 30).map((a) => `  - ${a.slug}${a.description ? ` - ${truncate(a.description, 120)}` : ""}`);
    const more = agents.length > 30 ? `\n  …${agents.length - 30} more` : "";
    sections.push(`AGENTS (${agents.length} spawnable)\n${lines.join("\n")}${more}\n\nDelegate to an agent for autonomous multi-step work. Spawn via the Agents UI or the agent_run tool when allowed.`);
  } else {
    sections.push(`AGENTS\n  (no agents enabled - see /agents to register one)`);
  }

  // Closing guidance.
  sections.push(`If a user asks "what's connected?" or "what tools do you have?", paraphrase this list - don't say you don't know.`);

  return sections.join("\n\n");
}

// ── Queries ─────────────────────────────────────────────────────────

interface ToolRow { name: string; description: string }
interface McpRow { name: string; description: string; category: string; status: string }
interface AgentRow { slug: string; description: string | null }

async function listAllowedTools(assistantId: string): Promise<ToolRow[]> {
  // tool_permissions × tools: only tools that are (a) globally enabled
  // and (b) explicitly allowed for this assistant.
  try {
    const r = await query<ToolRow>(
      `SELECT t.name, t.description
         FROM tools t
         JOIN tool_permissions tp ON tp.tool_id = t.id
        WHERE t.enabled = true AND tp.assistant_id = $1 AND tp.allowed = true
        ORDER BY t.name`,
      [assistantId],
    );
    if (r.rows.length > 0) return r.rows;
    // Fallback: when no per-assistant permissions exist for a fresh
    // assistant, surface every globally-enabled tool so the model has
    // something to work with rather than seeing an empty list.
    const all = await query<ToolRow>(
      `SELECT name, description FROM tools WHERE enabled = true ORDER BY name`,
    );
    return all.rows;
  } catch {
    return [];
  }
}

async function listAssistantMcps(assistantId: string): Promise<McpRow[]> {
  try {
    const r = await query<McpRow>(
      `SELECT m.name, m.description, m.category, m.status
         FROM mcp_servers m
         JOIN assistant_mcp_servers ams ON ams.mcp_server_id = m.id
        WHERE m.enabled = true AND ams.assistant_id = $1
        ORDER BY m.name`,
      [assistantId],
    );
    if (r.rows.length > 0) return r.rows;
    // Fallback: list globally enabled MCPs even if none are scoped to
    // this assistant - the user probably wants them visible regardless.
    const all = await query<McpRow>(
      `SELECT name, description, category, status FROM mcp_servers WHERE enabled = true ORDER BY name`,
    );
    return all.rows;
  } catch {
    return [];
  }
}

async function listSpawnableAgents(): Promise<AgentRow[]> {
  try {
    const r = await query<AgentRow>(
      `SELECT slug, description FROM agents WHERE enabled = true ORDER BY slug`,
    );
    return r.rows;
  } catch {
    return [];
  }
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1).trimEnd() + "…";
}
