/**
 * System-prompt builders for the three Multi-Agent roles.
 *
 * Context scoping (per migration-077 design + plan):
 *   - Orchestrator: full project context - recent conversation, skills
 *     index, connected stack (globally-enabled tools/MCPs/agents).
 *   - Planner    (3-tier): skills index + the orchestrator handoff.
 *     No raw memory, no connected stack.
 *   - Builder    : its single instruction, the skills index, and the
 *     tool definitions. No conversation history, no memory, no stack.
 */
import { query } from "../db.js";

const RULE = "═".repeat(60);

export interface OrchestratorContext {
  conversationId: string | null;
  userPrompt: string;
}

export async function buildOrchestratorSystemPrompt(ctx: OrchestratorContext): Promise<string> {
  const [skills, stack, history] = await Promise.all([
    listSkillsIndex(),
    renderGlobalConnectedStack(),
    ctx.conversationId ? recentConversation(ctx.conversationId, 10) : Promise.resolve(""),
  ]);
  return [
    `${RULE}\nROLE: ORCHESTRATOR\n${RULE}`,
    "You receive the user's prompt with full project context. Your job:",
    "  1. Decide what work needs to happen and produce a single instruction for the Builder (or the Planner, in 3-agent mode).",
    "  2. After the Builder/Planner returns, VERIFY the result against the user's intent.",
    "  3. If verification fails, issue a single revision instruction. Otherwise mark the run complete.",
    "Rules:",
    "  - You do NOT call tools yourself. The Builder is the one that executes.",
    "  - When asked to produce JSON output, return ONLY valid JSON - no prose, no markdown fences.",
    history ? `\n${RULE}\nRECENT CONVERSATION\n${RULE}\n${history}` : "",
    skills ? `\n${RULE}\nSKILLS INDEX\n${RULE}\n${skills}` : "",
    stack ? `\n${stack}` : "",
  ].filter(Boolean).join("\n\n");
}

export async function buildPlannerSystemPrompt(): Promise<string> {
  const skills = await listSkillsIndex();
  return [
    `${RULE}\nROLE: PLANNER\n${RULE}`,
    "The Orchestrator has handed you a goal. Decompose it into an ordered list of concrete steps a Builder can execute one at a time.",
    "Each step must be self-contained - the Builder receives ONLY that step's instruction, no other context.",
    "Rules:",
    "  - You do NOT execute. You plan, dispatch each step to the Builder, and aggregate the results.",
    "  - When asked for JSON, return ONLY valid JSON.",
    skills ? `\n${RULE}\nSKILLS INDEX\n${RULE}\n${skills}` : "",
  ].filter(Boolean).join("\n\n");
}

export async function buildBuilderSystemPrompt(): Promise<string> {
  const skills = await listSkillsIndex();
  return [
    `${RULE}\nROLE: BUILDER\n${RULE}`,
    "You receive ONE instruction. Execute it using the tools available to you and reply with the result.",
    "Rules:",
    "  - Do not ask for context that wasn't given - work from the instruction alone.",
    "  - Use tools when the instruction requires real-world effects (write a file, search the web, send a message). Otherwise reply directly.",
    "  - Keep the reply focused on the deliverable. The Orchestrator will verify it.",
    skills ? `\n${RULE}\nSKILLS INDEX\n${RULE}\n${skills}` : "",
  ].filter(Boolean).join("\n\n");
}

async function listSkillsIndex(): Promise<string> {
  try {
    const r = await query<{ name: string; description: string | null }>(
      `SELECT name, description FROM skills WHERE enabled = true ORDER BY name LIMIT 100`,
    );
    if (r.rows.length === 0) return "";
    return r.rows
      .map((s) => `  - ${s.name}${s.description ? ` - ${truncate(s.description, 120)}` : ""}`)
      .join("\n");
  } catch {
    return "";
  }
}

async function recentConversation(conversationId: string, limit: number): Promise<string> {
  try {
    const r = await query<{ role: string; content: string }>(
      `SELECT role, content FROM messages
        WHERE conversation_id = $1
        ORDER BY created_at DESC
        LIMIT $2`,
      [conversationId, limit],
    );
    if (r.rows.length === 0) return "";
    return r.rows
      .reverse()
      .map((m) => `${m.role.toUpperCase()}: ${truncate(m.content, 400)}`)
      .join("\n");
  } catch {
    return "";
  }
}

async function renderGlobalConnectedStack(): Promise<string> {
  try {
    const [tools, mcps, agents] = await Promise.all([
      query<{ name: string; description: string }>(
        `SELECT name, description FROM tools WHERE enabled = true ORDER BY name`,
      ),
      query<{ name: string; description: string; status: string }>(
        `SELECT name, description, status FROM mcp_servers WHERE enabled = true ORDER BY name`,
      ),
      query<{ slug: string; description: string | null }>(
        `SELECT slug, description FROM agents WHERE enabled = true ORDER BY slug LIMIT 30`,
      ),
    ]);
    const sections: string[] = [`${RULE}\nCONNECTED STACK (global)\n${RULE}`];
    if (tools.rows.length > 0) {
      sections.push(
        `TOOLS (${tools.rows.length})\n` +
          tools.rows.map((t) => `  - ${t.name}${t.description ? ` - ${truncate(t.description, 120)}` : ""}`).join("\n"),
      );
    }
    if (mcps.rows.length > 0) {
      sections.push(
        `MCP SERVERS (${mcps.rows.length})\n` +
          mcps.rows.map((m) => `  - ${m.name} (${m.status})`).join("\n"),
      );
    }
    if (agents.rows.length > 0) {
      sections.push(
        `AGENTS (${agents.rows.length})\n` +
          agents.rows.map((a) => `  - ${a.slug}${a.description ? ` - ${truncate(a.description, 100)}` : ""}`).join("\n"),
      );
    }
    return sections.join("\n\n");
  } catch {
    return "";
  }
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1).trimEnd() + "…";
}
