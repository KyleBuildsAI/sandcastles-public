/**
 * Model badges + task guide - the "what is this model good at?" layer.
 *
 * Every model in the registry gets colorful at-a-glance badges, computed
 * automatically from a blend of:
 *   - registry DATA (price per million, latency tier, capabilities,
 *     privacy tier) - fully automatic for new models;
 *   - PATTERN rules for quality/task strengths, calibrated to the July 2026
 *     leaderboards (LMArena / llm-stats / Artificial Analysis: Fable 5 #1
 *     composite, Gemini 3.x Pro leads coding arenas, Sonnet 5 = Opus-class
 *     coding at a third of the price, GPT-5.x + Opus 4.x frontier tier).
 *
 * A new model added to the registry gets badges instantly - no manual step.
 * The task guide answers "I've got this task, which model?" for
 * non-experts: top picks per task with plain-language reasons.
 */
import { Router } from "express";
import { query } from "../lib/db.js";

const router = Router();

export interface BadgeDef {
  id: string;
  label: string;
  /** Tailwind classes for the pill (bright + distinct per badge). The icon
   *  itself is client-side (system icon set, mapped by badge id). */
  color: string;
  description: string;
}

export const BADGE_CATALOG: BadgeDef[] = [
  { id: "frontier", label: "Frontier", color: "bg-fuchsia-500/20 text-fuchsia-300 border-fuchsia-500/40", description: "Top-tier intelligence - the strongest class of model available." },
  { id: "coder", label: "Top coder", color: "bg-emerald-500/20 text-emerald-300 border-emerald-500/40", description: "Leads coding benchmarks - best for building apps, widgets, and scripts." },
  { id: "writer", label: "Great writer", color: "bg-sky-500/20 text-sky-300 border-sky-500/40", description: "Strong prose, tone, and structure - best for emails, docs, and content." },
  { id: "reasoning", label: "Deep reasoning", color: "bg-violet-500/20 text-violet-300 border-violet-500/40", description: "Excels at multi-step logic, math, and analysis." },
  { id: "fast", label: "Fastest", color: "bg-amber-500/20 text-amber-300 border-amber-500/40", description: "Snappy responses - best when speed beats depth." },
  { id: "cheap", label: "Low cost", color: "bg-lime-500/20 text-lime-300 border-lime-500/40", description: "Costs pennies - best for high-volume or background work." },
  { id: "value", label: "Best value", color: "bg-orange-500/20 text-orange-300 border-orange-500/40", description: "Near-frontier quality at a fraction of the price." },
  { id: "vision", label: "Vision", color: "bg-cyan-500/20 text-cyan-300 border-cyan-500/40", description: "Understands images - screenshots, photos, diagrams." },
  { id: "local", label: "Private", color: "bg-teal-500/20 text-teal-300 border-teal-500/40", description: "Runs on your own hardware - nothing leaves the house." },
];

interface RegistryRow {
  name: string;
  provider: string | null;
  tier: string | null;
  capabilities: string[] | null;
  input_cost_per_million: string | number | null;
  latency_tier: string | null;
  privacy_tier: string | null;
  enabled: boolean;
  health_status: string | null;
}

/** Pattern rules for quality/task strengths (leaderboard-calibrated).
 *  Data-driven signals (price, latency, capabilities, privacy) are applied
 *  separately in computeBadges - these regexes only cover judgment calls. */
const P = {
  frontier: /opus|fable|mythos|gpt-5(\.\d+)?(-pro)?$|gemini-\d+(\.\d+)?-pro|grok-[45]/i,
  coder: /sonnet|opus|fable|gemini-\d+(\.\d+)?-pro|codex|deepseek|qwen.*coder|gpt-5/i,
  writer: /opus|sonnet|fable|gpt-5|gemini-\d+(\.\d+)?-pro/i,
  reasoning: /opus|fable|mythos|gpt-5|grok-4|r1|reason|think|o[34](-mini)?$/i,
  fastName: /haiku|flash|mini|nano|lite|-fast|8b|7b/i,
  value: /sonnet/i, // Sonnet 5: "Opus-class coding at a third of the price" (Jul 2026)
};

export function computeBadges(m: RegistryRow): string[] {
  const out: string[] = [];
  const name = m.name;
  const price = m.input_cost_per_million == null ? null : Number(m.input_cost_per_million);
  const caps = (m.capabilities ?? []).map((c) => String(c).toLowerCase());

  if (P.frontier.test(name)) out.push("frontier");
  if (P.coder.test(name)) out.push("coder");
  if (P.writer.test(name)) out.push("writer");
  if (P.reasoning.test(name)) out.push("reasoning");
  if (m.latency_tier === "fast" || P.fastName.test(name)) out.push("fast");
  // Data-driven: real registry pricing decides "cheap".
  if (price != null && price > 0 && price <= 1.0) out.push("cheap");
  if (P.value.test(name) && !out.includes("cheap")) out.push("value");
  if (caps.includes("vision")) out.push("vision");
  if (m.privacy_tier === "local") out.push("local");
  return out;
}

/** Task guide: plain-language tasks → which badge signals matter, in order. */
const TASKS: Array<{ id: string; label: string; want: string[]; blurb: string }> = [
  { id: "coding", label: "Build something (apps, widgets, code)", want: ["coder", "frontier"], blurb: "Code quality first - these lead the coding benchmarks." },
  { id: "writing", label: "Write something (emails, docs, content)", want: ["writer", "frontier"], blurb: "Best prose and tone." },
  { id: "research", label: "Research & analysis", want: ["reasoning", "frontier"], blurb: "Deep multi-step thinking." },
  { id: "quick", label: "Quick everyday questions", want: ["fast", "cheap"], blurb: "Instant and nearly free." },
  { id: "bulk", label: "High-volume background work", want: ["cheap", "fast"], blurb: "Pennies per thousand calls." },
  { id: "private", label: "Private (nothing leaves this machine)", want: ["local"], blurb: "Runs on your own hardware." },
];

router.get("/v1/models/badges", async (_req, res) => {
  try {
    const r = await query<RegistryRow>(
      `SELECT name, provider, tier, capabilities, input_cost_per_million,
              latency_tier, privacy_tier, enabled, health_status
         FROM model_registry`);
    const badges: Record<string, string[]> = {};
    for (const row of r.rows) badges[row.name] = computeBadges(row);
    res.json({ catalog: BADGE_CATALOG, badges });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// "I've got this task - which model?" Top picks per task, healthy+enabled
// only, ranked by how many wanted badges they carry (order-weighted).
router.get("/v1/models/guide", async (_req, res) => {
  try {
    const r = await query<RegistryRow>(
      `SELECT name, provider, tier, capabilities, input_cost_per_million,
              latency_tier, privacy_tier, enabled, health_status
         FROM model_registry
        WHERE enabled = true AND (health_status IS NULL OR health_status <> 'failed')`);
    const rows = r.rows.map((row) => ({ row, badges: computeBadges(row) }));
    const tasks = TASKS.map((t) => {
      const scored = rows
        .map(({ row, badges }) => {
          let score = 0;
          t.want.forEach((b, i) => { if (badges.includes(b)) score += (t.want.length - i) * 10; });
          // Tie-breakers apply ONLY when the model actually matched the task -
          // otherwise a frontier bonus lets cloud models leak into e.g. the
          // "private" task with zero matching badges.
          if (score > 0) {
            if (t.want[0] === "cheap" || t.want[0] === "fast") {
              const price = row.input_cost_per_million == null ? 99 : Number(row.input_cost_per_million);
              score += Math.max(0, 5 - price);
            } else if (badges.includes("frontier")) score += 3;
          }
          return { name: row.name, badges, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score);
      // Variety: one pick per model family (claude-opus-4-6/4-7 are the same
      // answer twice) so the three slots show genuinely different options.
      const seen = new Set<string>();
      const deduped: typeof scored = [];
      for (const s of scored) {
        const family = s.name.toLowerCase()
          .replace(/^(or|openrouter)[-_/]/, "") // OpenRouter mirrors = same family
          .replace(/[-_.](latest|preview|beta|high|low|fast)$/, "") // effort/channel variants
          .replace(/[-_.](\d+([-_.]\d+)*)$/, "")
          .replace(/[-_.](latest|preview|beta|high|low|fast)$/, "");
        if (seen.has(family)) continue;
        seen.add(family);
        deduped.push(s);
        if (deduped.length === 3) break;
      }
      const picks = deduped;
      return { ...t, picks };
    });
    res.json({ tasks });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
