/**
 * Synthesizer palette discovery - what the agent enumerates on first
 * call so it doesn't hardcode the palette.
 *
 * Reads directly from the same DB tables the /v1/{agents,assistants,
 * tools,mcp,skills,models} routes serve, plus the static node-type
 * catalog (trigger / output / logic / io / etc) that's code-defined
 * in the dashboard but mirrored here so the synthesizer knows what's
 * draggable on the canvas.
 *
 * Returns one shape any caller can pass straight into the LLM as a
 * system-prompt registry block (compact, by-category, slug-keyed).
 */
import { query } from "../db.js";

export interface PaletteEntity {
  slug: string;
  name: string;
  description?: string | null;
}

export interface PaletteSnapshot {
  /** Static node types every workflow can use (no DB-bound entity). */
  static_nodes: Array<{ type: string; subtype?: string; label: string; description: string }>;
  assistants: PaletteEntity[];
  agents:     PaletteEntity[];
  tools:      PaletteEntity[];
  mcps:       PaletteEntity[];
  skills:     PaletteEntity[];
  /** Models filtered to enabled + favorited + working - what the
   *  AI Models palette actually surfaces. */
  models:     Array<{ slug: string; provider: string; tier: string }>;
  /** Counts by category - useful for debugging "did discovery work". */
  counts: Record<string, number>;
}

const STATIC_NODES: PaletteSnapshot["static_nodes"] = [
  { type: "trigger",                label: "Manual Start",       description: "Workflow entry point. Fires the graph from this node." },
  { type: "trigger",                label: "Schedule Trigger",   description: "Cron-driven trigger (use mode=schedule + schedule_builder)." },
  { type: "io", subtype: "webhook", label: "Webhook Trigger",    description: "Inbound POST trigger at /v1/webhooks/<path>." },
  { type: "output",                 label: "Output",             description: "Workflow result. Generates files (txt/md/html/docx/pdf/csv/xlsx/json/yaml/xml/image/audio/video/zip) or returns the value." },
  { type: "logic", subtype: "condition", label: "Condition",     description: "Branches the flow - true / false outputs based on a JS expression." },
  { type: "logic", subtype: "loop",      label: "Loop",          description: "Iterate over an upstream array. Has a max-iterations cap." },
  { type: "logic", subtype: "wait",      label: "Wait",          description: "Pause for N seconds, capped at 60." },
  { type: "io",    subtype: "http",      label: "HTTP request",  description: "Outbound fetch - method + URL + headers + body." },
  { type: "io",    subtype: "postgres",  label: "Postgres query", description: "Read-only SQL against the SandCastles DB." },
  { type: "io",    subtype: "transform", label: "Transform",     description: "Sandboxed JS expression - no network, no fs." },
];

/** Probes the live DB for every category the synthesizer can compose
 *  from. Read-only. Safe to call on every invocation; React Query
 *  dedupe doesn't apply server-side, so callers should cache if hot. */
export async function enumeratePalette(): Promise<PaletteSnapshot> {
  const safe = async <T>(sql: string, mapper: (row: Record<string, unknown>) => T): Promise<T[]> => {
    try {
      const r = await query<Record<string, unknown>>(sql);
      return r.rows.map(mapper);
    } catch {
      return [];
    }
  };

  const [assistants, agents, tools, mcps, skills, models] = await Promise.all([
    safe(
      "SELECT slug, name, description FROM assistants WHERE enabled = true ORDER BY name",
      (r) => ({ slug: String(r.slug), name: String(r.name), description: r.description as string | null }),
    ),
    safe(
      "SELECT slug, name, description FROM agents WHERE enabled = true ORDER BY name",
      (r) => ({ slug: String(r.slug), name: String(r.name), description: r.description as string | null }),
    ),
    // tools + mcp_servers use `name` as their identifier - no `slug`
    // column. Alias name → slug so the rest of the pipeline (LLM
    // prompt block, agent draft validation) treats them uniformly.
    safe(
      "SELECT name AS slug, name, description FROM tools WHERE enabled = true ORDER BY name",
      (r) => ({ slug: String(r.slug), name: String(r.name), description: r.description as string | null }),
    ),
    safe(
      "SELECT name AS slug, name, description FROM mcp_servers WHERE enabled = true ORDER BY name",
      (r) => ({ slug: String(r.slug), name: String(r.name), description: r.description as string | null }),
    ),
    safe(
      "SELECT slug, name, description FROM skills WHERE enabled = true ORDER BY name",
      (r) => ({ slug: String(r.slug), name: String(r.name), description: r.description as string | null }),
    ),
    safe(
      "SELECT name, provider, tier FROM model_registry WHERE enabled = true AND favorited = true AND health_status = 'working' ORDER BY name",
      (r) => ({ slug: String(r.name), provider: String(r.provider), tier: String(r.tier) }),
    ),
  ]);

  return {
    static_nodes: STATIC_NODES,
    assistants, agents, tools, mcps, skills, models,
    counts: {
      static_nodes: STATIC_NODES.length,
      assistants: assistants.length,
      agents:     agents.length,
      tools:      tools.length,
      mcps:       mcps.length,
      skills:     skills.length,
      models:     models.length,
    },
  };
}

/** Render a snapshot as a compact text block suitable for inclusion
 *  in an LLM system prompt. The synthesizer's tool wrapper feeds this
 *  to the LLM along with the user's task. */
export function formatPaletteForPrompt(p: PaletteSnapshot): string {
  const lines: string[] = ["# WORKFLOW PALETTE", ""];

  lines.push(`## Static node types (${p.static_nodes.length})`);
  for (const n of p.static_nodes) {
    const subKey = n.subtype ? `:${n.subtype}` : "";
    lines.push(`- ${n.type}${subKey} - ${n.label}: ${n.description}`);
  }
  lines.push("");

  const sect = (title: string, items: PaletteEntity[]) => {
    if (items.length === 0) return;
    lines.push(`## ${title} (${items.length})`);
    for (const it of items) {
      const desc = it.description ? ` - ${it.description.slice(0, 120)}` : "";
      lines.push(`- ${it.slug}: ${it.name}${desc}`);
    }
    lines.push("");
  };

  sect("Assistants", p.assistants);
  sect("Agents",     p.agents);
  sect("Tools",      p.tools);
  sect("MCPs",       p.mcps);
  sect("Skills",     p.skills);

  if (p.models.length > 0) {
    lines.push(`## AI Models (${p.models.length})`);
    for (const m of p.models) lines.push(`- ${m.slug} (${m.provider} / ${m.tier})`);
    lines.push("");
  }

  return lines.join("\n");
}
