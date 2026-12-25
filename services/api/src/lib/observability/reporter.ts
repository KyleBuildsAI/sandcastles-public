import { query } from "../db.js";
import { chatCompletion } from "../llm.js";
import { getMetrics } from "./metrics.js";
import { logEvent } from "./logger.js";
import { syncRepeatableCron } from "../queue.js";
import { sendPushNotification } from "../push.js";

const WEEKLY_REPORT_DAY = parseInt(process.env.WEEKLY_REPORT_DAY ?? "0", 10);
const WEEKLY_REPORT_HOUR = parseInt(process.env.WEEKLY_REPORT_HOUR ?? "0", 10);
const LOG_RETENTION_DAYS = parseInt(process.env.LOG_RETENTION_DAYS ?? "30", 10);
// M11: Shared Telegram notification replaces the inline sendTelegramMessage
import { sendTelegramNotification as sendTelegramMessage } from "../telegram-notify.js";

export async function generateWeeklyReport(): Promise<void> {
  try {
    const metrics = await getMetrics("week");
    const periodEnd = new Date();
    const periodStart = new Date(periodEnd.getTime() - 7 * 24 * 60 * 60 * 1000);

    // Self-analysis runs on Opus - see v1.1.1 spec Item 6. The narrative is
    // reflective work on the system's own performance, not high-volume routine
    // chat, so the most-capable model is the right choice here.
    const metricsJson = JSON.stringify(metrics, null, 2);
    const response = await chatCompletion(
      [
        {
          role: "system",
          content: "Summarize this week's performance data into 3-5 bullet points. Focus on: notable changes, any concerning trends, cost efficiency, and one suggestion for improvement. Be concise - each bullet should be one sentence. Do not use markdown headers.",
        },
        { role: "user", content: `Data:\n${metricsJson}` },
      ],
      "claude-opus",
      {
        costContext: "weekly-report",
        maxTokens: 2048,
        temperature: 0.3,
      }
    );

    const summary = response.content;

    // Store in reports table
    const insertResult = await query<{ id: string }>(
      `INSERT INTO reports (report_type, period_start, period_end, summary, data)
       VALUES ('weekly', $1, $2, $3, $4) RETURNING id`,
      [periodStart.toISOString(), periodEnd.toISOString(), summary, JSON.stringify(metrics)]
    );
    const reportId = insertResult.rows[0].id;

    // Format date range
    const fmtDate = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    const dateRange = `${fmtDate(periodStart)}-${fmtDate(periodEnd)}`;

    // Build Telegram message
    const t = metrics.tasks;
    const c = metrics.cost;
    const telegramMsg = `Weekly Report (${dateRange})

${t.total} tasks, ${t.success_rate}% success rate
Total spend: $${c.total_usd.toFixed(2)} (avg $${c.avg_per_task.toFixed(4)}/task)
${t.failed} failure${t.failed !== 1 ? "s" : ""}${metrics.errors.total > 0 ? ` - ${metrics.errors.total} error${metrics.errors.total !== 1 ? "s" : ""} logged` : ""}

${summary.slice(0, 800)}

Full report: ${process.env.DASHBOARD_URL ?? "https://localhost:8443"}/reports`;

    // Send to Telegram
    await sendTelegramMessage(telegramMsg);

    // Send push notification
    const pushSummary = `${t.total} tasks, ${t.success_rate}% success, $${c.total_usd.toFixed(2)} spend`;
    sendPushNotification("Weekly Report", pushSummary, "/reports").catch(() => {});

    logEvent("info", "worker", `Weekly report generated: ${t.total} tasks, $${c.total_usd.toFixed(2)}`, {
      metadata: { period: "week", tasks: t.total, cost: c.total_usd },
    });

    // Second LLM pass: extract structured recommendations into meta_harness_changes.
    // Wrapped in its own try/catch - a failure here MUST NOT break the weekly
    // report flow. The narrative report is already saved above.
    try {
      const inserted = await extractMetaHarnessRecommendations(reportId, metricsJson);
      logEvent("info", "meta-harness", `Extracted ${inserted} recommendation(s) from weekly report`, {
        metadata: { report_id: reportId, count: inserted },
      });
    } catch (err) {
      logEvent("warn", "meta-harness", `Recommendation extraction failed: ${err instanceof Error ? err.message : String(err)}`, {
        metadata: { report_id: reportId },
      });
      // Continue - the narrative report is already saved
    }
  } catch (err) {
    logEvent("error", "worker", `Weekly report failed: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}

import { validateAction, actionRiskFloor, maxRisk, actionsPromptBlock, type RiskLevel } from "../meta-harness/actions.js";

/**
 * Extra prompt context so the model reasons about the live system rather
 * than a bare metrics dump: recurring errors plus operator feedback
 * (rejected titles must not be re-suggested; applied titles are done).
 * Best-effort - an empty string on failure must never break a scan.
 */
async function buildScanContext(): Promise<string> {
  try {
    const errors = await query<{ component: string; message: string; occurrences: string }>(
      `SELECT component, message, COUNT(*)::text AS occurrences
       FROM log_entries
       WHERE level = 'error' AND created_at > NOW() - interval '7 days'
       GROUP BY component, message
       ORDER BY COUNT(*) DESC
       LIMIT 15`,
    );
    const rejected = await query<{ title: string }>(
      `SELECT title FROM meta_harness_changes
       WHERE status IN ('rejected', 'dismissed') AND updated_at > NOW() - interval '30 days'
       ORDER BY updated_at DESC LIMIT 20`,
    );
    const applied = await query<{ title: string }>(
      `SELECT title FROM meta_harness_changes
       WHERE status = 'applied' AND updated_at > NOW() - interval '14 days'
       ORDER BY updated_at DESC LIMIT 20`,
    );

    const routingRules = await query<{ name: string; priority: number; enabled: boolean; condition: unknown; action: unknown }>(
      `SELECT name, priority, enabled, condition, action FROM routing_rules ORDER BY priority ASC LIMIT 30`,
    );
    const modelHealth = await query<{ name: string; tier: string | null; enabled: boolean; health_status: string | null }>(
      `SELECT name, tier, enabled, health_status FROM model_registry ORDER BY enabled DESC, name ASC LIMIT 40`,
    );
    const kairosAlerts = await query<{ severity: string; title: string; occurrences: string }>(
      `SELECT severity, title, COUNT(*)::text AS occurrences
       FROM alerts
       WHERE created_at > NOW() - interval '7 days'
       GROUP BY severity, title
       ORDER BY COUNT(*) DESC LIMIT 10`,
    ).catch(() => ({ rows: [] as Array<{ severity: string; title: string; occurrences: string }> }));

    // Synthesizer pipeline: the sibling "system proposes, operator approves"
    // loop. Surfacing its backlog lets the scan nudge stalled reviews and
    // reason about which proposals actually get adopted.
    const synthesizer = await query<{ kind: string; status: string; cnt: string }>(
      `SELECT 'workflow' AS kind, status, COUNT(*)::text AS cnt FROM workflow_candidates GROUP BY status
       UNION ALL SELECT 'project', status, COUNT(*)::text FROM project_candidates GROUP BY status
       UNION ALL SELECT 'widget', status, COUNT(*)::text FROM widget_candidates GROUP BY status`,
    ).catch(() => ({ rows: [] as Array<{ kind: string; status: string; cnt: string }> }));

    const parts: string[] = [];
    if (synthesizer.rows.length > 0) {
      parts.push(
        "Synthesizer proposal pipeline (auto-generated workflow/project/widget candidates by review status):\n" +
        synthesizer.rows.map((s) => `- ${s.kind}: ${s.status} x${s.cnt}`).join("\n"),
      );
    }
    if (errors.rows.length > 0) {
      parts.push(
        "Recurring errors (last 7 days):\n" +
        errors.rows.map((e) => `- [${e.component}] x${e.occurrences}: ${e.message.slice(0, 200)}`).join("\n"),
      );
    }
    if (kairosAlerts.rows.length > 0) {
      parts.push(
        "KAIROS monitoring alerts (last 7 days):\n" +
        kairosAlerts.rows.map((a) => `- [${a.severity}] x${a.occurrences}: ${a.title.slice(0, 150)}`).join("\n"),
      );
    }
    if (routingRules.rows.length > 0) {
      parts.push(
        "Current model-routing rules (priority order; use for routing suggestions - only reference model names / rule names / detector params that appear in this context):\n" +
        routingRules.rows.map((r) =>
          `- ${r.name} (priority ${r.priority}, ${r.enabled ? "on" : "off"}) when ${JSON.stringify(r.condition)} -> ${JSON.stringify(r.action)}`,
        ).join("\n"),
      );
    }
    if (modelHealth.rows.length > 0) {
      parts.push(
        "Model registry (name, tier, enabled, health):\n" +
        modelHealth.rows.map((m) => `- ${m.name} tier=${m.tier ?? "?"} enabled=${m.enabled} health=${m.health_status ?? "unknown"}`).join("\n"),
      );
    }
    if (rejected.rows.length > 0) {
      parts.push(
        "Operator REJECTED these recently - do NOT re-suggest them or close variants:\n" +
        rejected.rows.map((r) => `- ${r.title}`).join("\n"),
      );
    }
    if (applied.rows.length > 0) {
      parts.push(
        "Already applied recently (done - do not re-suggest):\n" +
        applied.rows.map((r) => `- ${r.title}`).join("\n"),
      );
    }
    return parts.join("\n\n");
  } catch {
    return "";
  }
}

/**
 * Self-improvement loop, factored out so the manual "Improve Performance Now"
 * UI button can run it without re-emitting Telegram/push notifications. The
 * scheduled weekly report and meta-harness scan paths also call this.
 *
 * Inserts 0-5 recommendations into meta_harness_changes for the given
 * report_id. A recommendation may carry a whitelisted executable action
 * (see lib/meta-harness/actions.ts); invalid actions are stripped so the
 * recommendation degrades to advisory instead of being lost. Returns the
 * inserted count.
 */
// ── Semantic dedupe for scan recommendations ─────────────────────────────────
// Scans read a rolling 7-day window, so consecutive runs re-derive the same
// advice with REPHRASED titles ("Populate avg_latency_ms per model" vs
// "Capture per-model latency metrics"), which exact-title matching misses.
// Titles are reduced to significant tokens (stopwords and the scan's generic
// verbs dropped, snake_case split) and compared by containment: shared/min.
const DEDUPE_STOPWORDS = new Set([
  "the", "a", "an", "of", "to", "in", "for", "with", "on", "at", "and", "or", "vs", "versus",
  "per", "across", "more", "very", "into", "from", "its", "is", "are", "as", "by",
  "investigate", "review", "fix", "populate", "capture", "enable", "diagnose", "triage",
  "improve", "reduce", "add", "root", "cause", "break", "down", "consider", "suppress",
  "better", "finer", "grained", "categorize", "consolidate", "profile", "shift",
]);

function significantTokens(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 1 && !/^\d+$/.test(t) && !DEDUPE_STOPWORDS.has(t)),
  );
}

/** True when the two titles share enough significant tokens to be the same ask. */
function isSemanticDuplicate(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  return shared >= 2 && shared / Math.min(a.size, b.size) >= 0.6;
}

export async function extractMetaHarnessRecommendations(
  reportId: string,
  metricsJson: string,
): Promise<number> {
  const scanContext = await buildScanContext();

  // Everything still open, or resolved in the last 14 days: the LLM is told
  // not to re-propose these, and the insert loop fuzzy-matches against them.
  const existing = await query<{ title: string }>(
    `SELECT title FROM meta_harness_changes
     WHERE status = 'pending' OR updated_at > NOW() - interval '14 days'
     ORDER BY created_at DESC LIMIT 120`,
  );
  const knownTitles = existing.rows.map((r) => r.title);
  const knownTokenSets = knownTitles.map((t) => significantTokens(t));
  const alreadyTracked = knownTitles.length
    ? `\n\nAlready tracked (open or recently addressed) - do NOT re-propose these or rephrasings/semantic equivalents of them; only report genuinely NEW findings:\n${knownTitles.slice(0, 60).map((t) => `- ${t}`).join("\n")}`
    : "";

  const recsResponse = await chatCompletion(
    [
      {
        role: "system",
        content: `You are analyzing system performance metrics to suggest improvements. Output ONLY a JSON array (no markdown, no prose) of 0-5 recommendations. Each recommendation has this shape:
{
  "title": "Short imperative title (max 80 chars)",
  "rationale": "1-2 sentences explaining why this is worth doing, citing specific metrics",
  "category": "one of: cost, reliability, performance, capability, observability, routing, general",
  "severity": "one of: info, warn, critical",
  "risk_level": "one of: low, medium, high - how risky is APPLYING this change (low = pure observability/cost tag, medium = default, high = changes prompts/tool behavior or is destructive)",
  "action": OPTIONAL - include ONLY when one of the executable actions below directly implements the recommendation; omit otherwise. Shape: {"type": "<action type>", "params": {...}}
}

Executable actions available (anything else must be advisory-only, no action field):
${actionsPromptBlock()}

Rules for actions: params must match exactly; never invent model names, skill slugs, rule names, or detector ids - only use ones present in the metrics/context; the action's risk floor overrides a lower risk_level claim.

Smart routing (category "routing"): study the per-model usage in the metrics - calls, average latency, cost, and error counts - together with the current routing rules. Suggest routing improvements when the data supports them: repetitive cheap traffic running on an expensive model, a failing model still receiving traffic, a niche context that deserves its own rule, or an existing rule that no longer earns its priority. Prefer a routing_rule.create or routing_rule.set_enabled action when it directly implements the suggestion.

Only suggest concrete, actionable changes. If the metrics look healthy and you have nothing to suggest, return [].`,
      },
      {
        role: "user",
        content: `Metrics:\n${metricsJson}${scanContext ? `\n\n${scanContext}` : ""}${alreadyTracked}`,
      },
    ],
    "claude-opus",
    {
      costContext: "meta-harness-recs",
      maxTokens: 2048,
      temperature: 0.2,
    }
  );

  let raw = recsResponse.content.trim();
  raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const parsed = JSON.parse(raw) as unknown;

  if (!Array.isArray(parsed)) {
    throw new Error("Recommendations response was not an array");
  }
  const recs = parsed as Array<{
    title: unknown;
    rationale: unknown;
    category?: unknown;
    severity?: unknown;
    risk_level?: unknown;
    action?: unknown;
  }>;

  const ALLOWED_SEVERITIES = new Set(["info", "warn", "critical"]);
  const ALLOWED_RISKS = new Set(["low", "medium", "high"]);
  let inserted = 0;
  for (const rec of recs) {
    if (typeof rec.title !== "string" || typeof rec.rationale !== "string") continue;
    // Semantic dedup against the operator's queue AND recent feedback (and
    // against titles inserted earlier in this same batch): the scan re-derives
    // the same advice with rephrased titles, so exact matching is not enough.
    const tokens = significantTokens(rec.title);
    if (knownTokenSets.some((known) => isSemanticDuplicate(tokens, known))) {
      logEvent("info", "meta-harness", `Deduped rephrased recommendation: "${rec.title.slice(0, 80)}"`, {
        metadata: { report_id: reportId },
      });
      continue;
    }
    knownTokenSets.push(tokens);
    const category = typeof rec.category === "string" ? rec.category : "general";
    const severity = typeof rec.severity === "string" && ALLOWED_SEVERITIES.has(rec.severity)
      ? rec.severity
      : "info";
    // Unknown / missing risk → "medium" per migration-066 contract: legacy
    // safe default keeps the row in the bulk-apply opt-in lane.
    let risk: RiskLevel = typeof rec.risk_level === "string" && ALLOWED_RISKS.has(rec.risk_level)
      ? (rec.risk_level as RiskLevel)
      : "medium";

    // Actions: strip invalid ones (the rec survives as advisory); enforce
    // the registry risk floor so a mislabeled destructive action can never
    // reach the low-risk auto-execute lane.
    let action: { type: string; params: Record<string, unknown> } | null = null;
    if (rec.action !== undefined && rec.action !== null) {
      const invalid = validateAction(rec.action);
      if (invalid) {
        logEvent("warn", "meta-harness", `Dropped invalid action on "${rec.title.slice(0, 80)}": ${invalid}`, {
          metadata: { report_id: reportId },
        });
      } else {
        action = rec.action as { type: string; params: Record<string, unknown> };
        risk = maxRisk(risk, actionRiskFloor(action.type));
      }
    }

    await query(
      `INSERT INTO meta_harness_changes (report_id, title, rationale, category, severity, risk_level, action)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        reportId,
        rec.title.slice(0, 200),
        rec.rationale.slice(0, 2000),
        category,
        severity,
        risk,
        action ? JSON.stringify(action) : null,
      ]
    );
    inserted++;
  }
  return inserted;
}

// In-process mutex for the manual "Improve Performance Now" button. Prevents
// duplicate concurrent runs if the user double-clicks while a run is in flight.
let improvementInFlight: Promise<MetaHarnessRunResult> | null = null;
let lastImprovementStartedAt: number | null = null;

export interface MetaHarnessRunResult {
  report_id: string;
  recommendations_added: number;
  duration_ms: number;
  started_at: string;
  finished_at: string;
}

/**
 * Manual self-improvement run - generates a fresh metrics snapshot, runs the
 * recommendation extractor, persists a marker report row, returns counts.
 *
 * Skips Telegram and push notifications (those belong to the scheduled weekly
 * cadence, not on-demand operator-initiated runs). Concurrency-guarded by the
 * module-level mutex above.
 */
export async function runMetaHarnessImprovementNow(): Promise<MetaHarnessRunResult> {
  if (improvementInFlight) return improvementInFlight;

  const startedAt = Date.now();
  lastImprovementStartedAt = startedAt;
  improvementInFlight = (async () => {
    try {
      const metrics = await getMetrics("week");
      const metricsJson = JSON.stringify(metrics, null, 2);
      const periodEnd = new Date(startedAt);
      const periodStart = new Date(startedAt - 7 * 24 * 60 * 60 * 1000);

      const insertResult = await query<{ id: string }>(
        `INSERT INTO reports (report_type, period_start, period_end, summary, data)
         VALUES ('manual_improvement', $1, $2, $3, $4) RETURNING id`,
        [
          periodStart.toISOString(),
          periodEnd.toISOString(),
          "Manual self-improvement run - recommendations only.",
          JSON.stringify(metrics),
        ],
      );
      const reportId = insertResult.rows[0].id;

      const inserted = await extractMetaHarnessRecommendations(reportId, metricsJson);
      const finishedAt = Date.now();
      logEvent("info", "meta-harness", `Manual improvement run produced ${inserted} recommendation(s)`, {
        metadata: { report_id: reportId, count: inserted, duration_ms: finishedAt - startedAt },
      });
      return {
        report_id: reportId,
        recommendations_added: inserted,
        duration_ms: finishedAt - startedAt,
        started_at: new Date(startedAt).toISOString(),
        finished_at: new Date(finishedAt).toISOString(),
      };
    } catch (err) {
      logEvent("error", "meta-harness", `Manual improvement run failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    } finally {
      improvementInFlight = null;
    }
  })();
  return improvementInFlight;
}

export function getMetaHarnessRunStatus(): { running: boolean; started_at: string | null } {
  return {
    running: improvementInFlight !== null,
    started_at: improvementInFlight && lastImprovementStartedAt ? new Date(lastImprovementStartedAt).toISOString() : null,
  };
}

export async function scheduleWeeklyReport(): Promise<void> {
  const pattern = `0 ${WEEKLY_REPORT_HOUR} * * ${WEEKLY_REPORT_DAY}`;
  await syncRepeatableCron("weekly-report", pattern);
  logEvent("info", "worker", `Weekly report scheduled: "${pattern}" America/Los_Angeles`);
}

export async function pruneLogs(): Promise<void> {
  try {
    const result = await query(
      `DELETE FROM log_entries WHERE created_at < NOW() - make_interval(days => $1)`,
      [LOG_RETENTION_DAYS]
    );
    const deleted = (result as { rowCount: number }).rowCount ?? 0;
    logEvent("info", "worker", `Log pruning complete: ${deleted} entries deleted (retention: ${LOG_RETENTION_DAYS} days)`, {
      metadata: { deleted, retention_days: LOG_RETENTION_DAYS },
    });
  } catch (err) {
    logEvent("error", "worker", `Log pruning failed: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}

export async function scheduleDailyPrune(): Promise<void> {
  await syncRepeatableCron("prune-logs", "0 3 * * *");
  logEvent("info", "worker", `Log pruning scheduled: "0 3 * * *" America/Los_Angeles`);
}
