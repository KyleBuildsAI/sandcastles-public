/**
 * Agent run → user-friendly progress view-model.
 *
 * Pure transformer: raw run + steps in, view-model out. Zero React,
 * zero side effects, zero dependencies on the rest of the dashboard.
 *
 * Goals:
 *   - Translate Think/Act/Observe steps into 7 high-level stages.
 *   - Group consecutive related steps into "milestones" with counts
 *     (e.g. "Researching domain ideas - 3 searches, 2 sources").
 *   - Surface ONLY user-safe summaries - never expose raw thought CoT.
 *   - Compute progress %, current activity microcopy, next-action hint,
 *     and any blocker/warning the user should see.
 *
 * The Simple, Workflow, and Debug views all consume the same
 * AgentProgress object - Simple shows the headline + summary,
 * Workflow shows the milestone graph, Debug falls back to raw steps.
 */

export type Stage =
  | "understanding"
  | "planning"
  | "clarifying"
  | "researching"
  | "tools"
  | "checking"
  | "synthesizing"
  | "finalizing";

export const STAGE_LABEL: Record<Stage, string> = {
  understanding: "Understanding request",
  planning:      "Planning",
  clarifying:    "Clarifying with you",
  researching:   "Researching",
  tools:         "Using tools",
  checking:      "Checking results",
  synthesizing:  "Synthesizing answer",
  finalizing:    "Finalizing output",
};

/** Canonical ordering used by the Workflow view's phase rail.
 *  Renderers iterate this when building the always-visible rail. */
export const STAGE_ORDER: Stage[] = [
  "understanding",
  "planning",
  "clarifying",
  "researching",
  "tools",
  "checking",
  "synthesizing",
  "finalizing",
];

export type MilestoneStatus = "queued" | "running" | "completed" | "failed" | "skipped";

export interface Milestone {
  id: string;            // stable across renders for animation
  stage: Stage;
  label: string;         // user-facing ("Researching domain ideas")
  detail?: string;       // optional second line ("3 searches, 2 sources")
  status: MilestoneStatus;
  stepIds: string[];     // raw step ids to surface on click-to-expand
  counts?: { searches?: number; sources?: number; tools?: number; retries?: number };
  startedAt?: string;
  completedAt?: string;
}

export interface AgentProgress {
  status: "running" | "completed" | "failed" | "waiting" | "needs_input" | "blocked";
  progressPct: number;
  currentStage: Stage;
  currentStageLabel: string;
  activitySummary: string;
  completedMilestones: Milestone[];
  currentMilestone: Milestone | null;
  upcomingMilestones: Milestone[];
  /** Concrete next action prediction. May be empty if unknown. */
  nextAction: string;
  /** User-facing blocker or warning, never raw CoT. */
  blockerMessage: string | null;
  metrics: {
    steps: number;
    cost: number;
    tokensIn: number;
    tokensOut: number;
    elapsed: string;
  };
  /** Raw step count by category for the Debug filter. */
  rawCounts: { think: number; act: number; observe: number; replan: number; error: number; tool: number; total: number };
  /** A short, plain-English narrative of what happened in this run. Five
   *  optional one-liners - understood / checked / found / now / next.
   *  Synthesized from milestones + plan; never exposes raw thought. */
  story: {
    understood: string | null;
    checked: string | null;
    found: string | null;
    now: string | null;
    next: string | null;
  };
}

interface RawStep {
  id: string;
  step_number: number;
  phase: string;
  thought: string | null;
  action: unknown;
  observation: string | null;
  status: string;
  created_at: string;
  duration_ms: number | null;
  error: string | null;
}

interface RawRun {
  status: string;
  steps: RawStep[];
  current_step: number;
  total_steps: number;
  cost_usd: number | string;
  tokens_in: number;
  tokens_out: number;
  started_at: string | null;
  completed_at: string | null;
  plan: { items: Array<{ key: string; description: string; status: string }> } | null;
  task_lifecycle_phase?: string | null;
  task_error_details?: { blocked?: boolean; summary?: string; reason?: string } | null;
  result?: string | null;
  error?: string | null;
  // Migration 062 - server-computed pause-aware active runtime.
  active_elapsed_seconds?: number | null;
  total_paused_seconds?: number;
  paused_at?: string | null;
}

// ── Stage classification heuristics ───────────────────────────────────────
//
// The runner emits raw phases (think/act/observe/replan/final) and
// actions with a `tool` name. We map those to a high-level Stage by
// looking at WHAT the step is doing, not just the phase.

function toolNameOf(action: unknown): string | null {
  if (!action || typeof action !== "object") return null;
  const t = (action as { tool?: unknown }).tool;
  return typeof t === "string" ? t : null;
}

function isClarificationStep(step: RawStep): boolean {
  if (step.phase === "act") {
    const t = (step.action as { type?: string } | null)?.type;
    if (t === "message_user") {
      const msg = (step.action as { message?: string } | null)?.message ?? "";
      if (/clarification|direction before research/i.test(msg)) return true;
    }
  }
  if (step.phase === "observe" && typeof step.observation === "string"
      && /clarification answers|recommended defaults/i.test(step.observation)) return true;
  return false;
}

function stageOf(step: RawStep, isFirst: boolean): Stage {
  if (isClarificationStep(step)) return "clarifying";
  if (step.phase === "replan") return "planning";
  if (step.phase === "final") return "finalizing";
  if (step.phase === "think") {
    if (isFirst) return "understanding";
    return "checking"; // mid-run reflection ≈ reviewing
  }
  if (step.phase === "act") {
    const tool = toolNameOf(step.action) ?? "";
    if (/search|google|web|brave|fetch|browser|scrape|crawl|read_url/i.test(tool)) return "researching";
    if (/^(write|create|generate|compose|draft|deliver|report|finalize)/i.test(tool)) return "synthesizing";
    return "tools";
  }
  if (step.phase === "observe") return "checking";
  return "tools";
}

// User-facing milestone label per (stage, tool). Avoid exposing raw
// internal jargon. If the stage repeats with a new tool, group them.
function labelFor(stage: Stage, primaryTool: string | null, hint?: "clarification"): string {
  if (hint === "clarification") return "Clarifying request";
  if (stage === "understanding") return "Understanding the request";
  if (stage === "planning") return "Planning the approach";
  if (stage === "researching") {
    if (!primaryTool) return "Gathering information";
    if (/search|google|brave/i.test(primaryTool)) return "Searching the web";
    if (/fetch|read_url|browser|scrape/i.test(primaryTool)) return "Reviewing sources";
    return "Researching";
  }
  if (stage === "tools") {
    if (primaryTool) return `Using ${humanizeTool(primaryTool)}`;
    return "Running tools";
  }
  if (stage === "checking") return "Reviewing results";
  if (stage === "synthesizing") return "Composing the answer";
  if (stage === "finalizing") return "Finalizing the output";
  return "Working";
}

function humanizeTool(t: string): string {
  return t
    .replace(/_/g, " ")
    .replace(/\bapi\b/i, "API")
    .replace(/\burl\b/i, "URL")
    .toLowerCase();
}

// One-sentence microcopy for the latest activity. Drives the Simple
// view's headline. Pulled from step.thought.summary if present (the
// runner persists a user-safe envelope), otherwise inferred from
// the stage + tool.
function activityMicrocopy(latest: RawStep | null, stage: Stage, primaryTool: string | null): string {
  // Prefer the runner-provided summary envelope when present.
  if (latest?.phase === "think" && typeof latest.thought === "string" && latest.thought.startsWith("{")) {
    try {
      const obj = JSON.parse(latest.thought) as { summary?: string };
      if (obj.summary && obj.summary.length > 0 && obj.summary.length < 200) return obj.summary;
    } catch { /* fall through */ }
  }
  if (latest?.error) return "One lookup failed, but the agent recovered and continued.";
  if (stage === "understanding") return "Reading the request and pulling out the key constraints.";
  if (stage === "planning") return "Building a plan of attack.";
  if (stage === "researching") {
    if (primaryTool && /search|brave|google/i.test(primaryTool)) return "Searching for useful sources.";
    if (primaryTool && /fetch|read_url|browser/i.test(primaryTool)) return "Reviewing source details.";
    return "Gathering relevant background.";
  }
  if (stage === "tools") {
    if (primaryTool) return `Working with ${humanizeTool(primaryTool)}.`;
    return "Running supporting tools.";
  }
  if (stage === "checking") return "Cross-checking results against your goal.";
  if (stage === "synthesizing") return "Drafting the answer.";
  if (stage === "finalizing") return "Polishing the final output.";
  return "Working on the task.";
}

// Predict next action from current stage + plan items. The plan is
// authoritative when present; otherwise we project forward by stage.
function nextActionFor(stage: Stage, plan: RawRun["plan"]): string {
  const nextPlan = plan?.items.find((i) => i.status !== "done");
  if (nextPlan) return nextPlan.description;
  if (stage === "understanding") return "Draft the plan";
  if (stage === "planning") return "Start the research";
  if (stage === "researching") return "Review and filter what was found";
  if (stage === "tools") return "Verify the tool output";
  if (stage === "checking") return "Begin composing the answer";
  if (stage === "synthesizing") return "Polish and deliver";
  if (stage === "finalizing") return "Wrap up";
  return "";
}

/**
 * Migration 062 - pause-aware active elapsed.
 *
 * Prefers the backend's `active_elapsed_seconds` (computed once on
 * the server, frozen at paused_at when paused, frozen at completed_at
 * when terminal). Falls back to wall-clock duration only for legacy
 * rows that haven't been re-fetched since the migration.
 */
function elapsedString(run: RawRun): string {
  const fromBackend = run.active_elapsed_seconds;
  if (fromBackend != null) {
    const totalSec = Math.max(0, Math.floor(fromBackend));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }
  // Legacy fallback. Best-effort subtract any paused seconds we know
  // about; freeze at paused_at when paused or completed_at when done.
  if (!run.started_at) return "-";
  const start = new Date(run.started_at).getTime();
  const isPaused = run.status === "paused" || run.status === "awaiting_input";
  const isTerminal = run.status === "completed" || run.status === "failed" || run.status === "cancelled";
  const endMs = isTerminal && run.completed_at
    ? new Date(run.completed_at).getTime()
    : isPaused && run.paused_at
      ? new Date(run.paused_at).getTime()
      : Date.now();
  const totalPausedMs = (run.total_paused_seconds ?? 0) * 1000;
  const ms = Math.max(0, endMs - start - totalPausedMs);
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

// ── Main transformer ─────────────────────────────────────────────────────

/**
 * Roll the milestones array up into one PhaseSummary per Stage that
 * has activity, in canonical STAGE_ORDER. Used by the redesigned
 * Workflow view's phase rail + per-phase cards. Aggregates counts
 * across milestones in the same stage so a run that reseached three
 * times shows "5 searches · 3 sources reviewed" once instead of
 * three nearly-identical "Researching domain ideas" rows.
 */
export interface PhaseSummary {
  stage: Stage;
  label: string;
  status: MilestoneStatus;
  stepIds: string[];
  counts: { searches: number; sources: number; tools: number; retries: number };
  startedAt?: string;
  completedAt?: string;
  /** True if any underlying milestone hit the failed status. */
  hasFailure: boolean;
}

export function rollupPhases(milestones: Milestone[], currentMilestone: Milestone | null): PhaseSummary[] {
  const byStage = new Map<Stage, PhaseSummary>();
  const allMilestones = currentMilestone
    ? [...milestones.filter((m) => m.id !== currentMilestone.id), currentMilestone]
    : milestones;
  for (const m of allMilestones) {
    const existing = byStage.get(m.stage);
    const counts = m.counts ?? {};
    if (existing) {
      existing.stepIds.push(...m.stepIds);
      existing.counts.searches += counts.searches ?? 0;
      existing.counts.sources  += counts.sources  ?? 0;
      existing.counts.tools    += counts.tools    ?? 0;
      existing.counts.retries  += counts.retries  ?? 0;
      existing.completedAt = m.completedAt ?? existing.completedAt;
      // Status precedence: failed > running > completed
      if (m.status === "failed") { existing.hasFailure = true; existing.status = "failed"; }
      else if (m.status === "running" && existing.status !== "failed") existing.status = "running";
    } else {
      byStage.set(m.stage, {
        stage: m.stage,
        label: STAGE_LABEL[m.stage],
        status: m.status,
        stepIds: [...m.stepIds],
        counts: {
          searches: counts.searches ?? 0,
          sources: counts.sources ?? 0,
          tools: counts.tools ?? 0,
          retries: counts.retries ?? 0,
        },
        startedAt: m.startedAt,
        completedAt: m.completedAt,
        hasFailure: m.status === "failed",
      });
    }
  }
  // Return in STAGE_ORDER so the rail/cards are deterministic.
  return STAGE_ORDER.filter((s) => byStage.has(s)).map((s) => byStage.get(s)!);
}

export function transformAgentProgress(run: RawRun): AgentProgress {
  const steps = run.steps ?? [];
  const isBlocked = !!(run.task_error_details && run.task_error_details.blocked);
  const status: AgentProgress["status"] =
      isBlocked ? "blocked"
    : run.task_lifecycle_phase === "deliver" || run.status === "completed" ? "completed"
    : run.status === "failed" ? "failed"
    : run.status === "awaiting_input" ? "needs_input"
    : run.status === "paused" ? "waiting"
    : "running";

  // Group consecutive steps with the same Stage into a Milestone.
  // The milestone is "running" if it contains the latest step AND
  // the run is still active; otherwise "completed" (or "failed" if
  // any step inside errored).
  const milestones: Milestone[] = [];
  let currentGroup: Milestone | null = null;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const stage = stageOf(step, i === 0);
    const tool = toolNameOf(step.action);
    const clarificationHint = isClarificationStep(step) ? "clarification" as const : undefined;

    const sameGroup = currentGroup && currentGroup.stage === stage
      && (currentGroup.label === "Clarifying request") === (clarificationHint === "clarification");
    if (!sameGroup) {
      if (currentGroup) milestones.push(currentGroup);
      currentGroup = {
        id: `m-${step.id}`,
        stage,
        label: labelFor(stage, tool, clarificationHint),
        status: "running",
        stepIds: [],
        counts: {},
        startedAt: step.created_at,
      };
    }

    currentGroup!.stepIds.push(step.id);
    if (step.error || step.status === "failed") {
      currentGroup!.status = "failed";
    }

    // Tally counts per category.
    const c = currentGroup!.counts!;
    if (step.phase === "act" && tool) {
      if (/search|brave|google/i.test(tool)) c.searches = (c.searches ?? 0) + 1;
      else if (/fetch|read_url|browser|scrape/i.test(tool)) c.sources = (c.sources ?? 0) + 1;
      else c.tools = (c.tools ?? 0) + 1;
    }
    if (step.phase === "replan") c.retries = (c.retries ?? 0) + 1;
  }
  if (currentGroup) milestones.push(currentGroup);

  // Mark all but the last as completed when the run is done OR when
  // a newer milestone exists (we've moved on from the previous one).
  for (let i = 0; i < milestones.length; i++) {
    const isLast = i === milestones.length - 1;
    if (!isLast && milestones[i].status === "running") milestones[i].status = "completed";
    if (isLast) {
      if (status === "completed") milestones[i].status = "completed";
      else if (status === "failed" || status === "blocked") {
        if (milestones[i].status !== "failed") milestones[i].status = "failed";
      } else if (status === "running") milestones[i].status = "running";
      else milestones[i].status = "completed";
    }
    // Synthesize detail line from counts.
    const c = milestones[i].counts ?? {};
    const parts: string[] = [];
    if (c.searches) parts.push(`${c.searches} search${c.searches === 1 ? "" : "es"}`);
    if (c.sources) parts.push(`${c.sources} source${c.sources === 1 ? "" : "s"} reviewed`);
    if (c.tools) parts.push(`${c.tools} tool call${c.tools === 1 ? "" : "s"}`);
    if (c.retries) parts.push(`${c.retries} retr${c.retries === 1 ? "y" : "ies"}`);
    if (parts.length > 0) milestones[i].detail = parts.join(" · ");
    const lastStep = steps.find((s) => s.id === milestones[i].stepIds[milestones[i].stepIds.length - 1]);
    if (lastStep && (milestones[i].status === "completed" || milestones[i].status === "failed")) {
      milestones[i].completedAt = lastStep.created_at;
    }
  }

  const currentMilestone = status === "running" ? (milestones[milestones.length - 1] ?? null) : null;
  const completedMilestones = currentMilestone
    ? milestones.slice(0, -1).filter((m) => m.status === "completed")
    : milestones.filter((m) => m.status === "completed");

  // Stage-projected upcoming list - show the user what's coming next
  // when we have a plan to anchor it. Without a plan, just suggest
  // the conventional next two stages.
  const stageOrder = STAGE_ORDER;
  const currentIdx = stageOrder.indexOf(currentMilestone?.stage ?? "finalizing");
  const upcomingMilestones: Milestone[] = stageOrder.slice(currentIdx + 1).map((s) => ({
    id: `upcoming-${s}`,
    stage: s,
    label: labelFor(s, null),
    status: "queued" as MilestoneStatus,
    stepIds: [],
  }));

  // Progress %
  let progressPct = 0;
  if (status === "completed") progressPct = 100;
  else if (run.plan?.items && run.plan.items.length > 0) {
    progressPct = Math.round(
      (run.plan.items.filter((i) => i.status === "done").length / run.plan.items.length) * 100
    );
  } else if (status === "running") {
    // Without a plan, estimate from stage position.
    progressPct = Math.min(95, Math.round(((currentIdx + 1) / stageOrder.length) * 100));
  } else if (status === "failed" || status === "blocked") {
    progressPct = Math.min(95, Math.round(((currentIdx + 1) / stageOrder.length) * 80));
  }

  const latest = steps.length > 0 ? steps[steps.length - 1] : null;
  const latestTool = latest ? toolNameOf(latest.action) : null;
  const currentStage: Stage = currentMilestone?.stage ?? (steps.length > 0 ? stageOf(steps[steps.length - 1], false) : "understanding");

  let activitySummary = activityMicrocopy(latest, currentStage, latestTool);
  // v1.5 - clarification gate microcopy. The runner pauses with
  // task_error_details.reason === "awaiting_clarification" right
  // after planning; surface a distinct headline so the user knows
  // this isn't a generic "needs input" pause.
  const isClarifying = run.task_error_details?.reason === "awaiting_clarification";
  if (status === "completed") activitySummary = "All done. The agent finished the task.";
  else if (status === "failed") activitySummary = "The run stopped before finishing. Debug View has the technical details.";
  else if (isClarifying) activitySummary = "Waiting on your input to choose the best direction.";
  else if (status === "needs_input") activitySummary = "Waiting on your input to keep going.";
  else if (status === "waiting") activitySummary = "Paused. Resume whenever you're ready.";
  else if (status === "blocked") activitySummary = "Stopped at a blocker. Review the options below to resume.";

  // Blocker copy - ALWAYS the user-facing summary, never the internal report.
  let blockerMessage: string | null = null;
  if (isBlocked && run.task_error_details?.summary) {
    blockerMessage = run.task_error_details.summary;
  } else if (status === "failed" && run.error) {
    // Trim to first sentence so we don't leak stack traces into Simple view.
    blockerMessage = run.error.split(/[.\n]/)[0].slice(0, 200);
  } else if (status !== "running" && status !== "completed") {
    // Latest error step, if any.
    const erroredStep = [...steps].reverse().find((s) => s.error);
    if (erroredStep?.error) blockerMessage = `Last failure: ${erroredStep.error.split(/[.\n]/)[0].slice(0, 160)}`;
  }

  // Raw counts for Debug filter chips.
  const rawCounts = { think: 0, act: 0, observe: 0, replan: 0, error: 0, tool: 0, total: steps.length };
  for (const s of steps) {
    if (s.phase === "think") rawCounts.think++;
    else if (s.phase === "act") { rawCounts.act++; if (toolNameOf(s.action)) rawCounts.tool++; }
    else if (s.phase === "observe") rawCounts.observe++;
    else if (s.phase === "replan") rawCounts.replan++;
    if (s.error || s.status === "failed") rawCounts.error++;
  }

  // ── Run Story ────────────────────────────────────────────────────────
  // Five optional one-liners derived from milestones, plan items, and
  // status. Reads as plain English; pulls no raw thought. Each line is
  // null when there's nothing meaningful to say so the UI can omit it.
  const understandingMilestone = milestones.find((m) => m.stage === "understanding");
  const understoodLine: string | null = understandingMilestone
    ? "Read the request and pulled out the key constraints."
    : (steps.length > 0 ? "Began the task." : null);

  const researchMilestones = milestones.filter((m) => m.stage === "researching");
  const totalSearches = researchMilestones.reduce((acc, m) => acc + (m.counts?.searches ?? 0), 0);
  const totalSources = researchMilestones.reduce((acc, m) => acc + (m.counts?.sources ?? 0), 0);
  const checkedLine: string | null = researchMilestones.length > 0
    ? `Ran ${totalSearches} search${totalSearches === 1 ? "" : "es"}` +
      (totalSources > 0 ? ` and reviewed ${totalSources} source${totalSources === 1 ? "" : "s"}.` : ".")
    : null;

  const completedPlanItems = run.plan?.items.filter((i) => i.status === "done") ?? [];
  const foundLine: string | null = completedPlanItems.length > 0
    ? `Wrapped up ${completedPlanItems.length} of ${run.plan!.items.length} plan items so far.`
    : (milestones.find((m) => m.stage === "checking")
        ? "Filtered and reviewed the results against your goal."
        : null);

  const nowLine: string | null = status === "running" ? activitySummary
    : status === "completed" ? "Delivered the final output."
    : status === "failed" ? "Stopped before finishing."
    : status === "blocked" ? "Hit a blocker - needs a decision to continue."
    : status === "needs_input" ? "Paused for your input."
    : status === "waiting" ? "Paused - ready to resume."
    : null;

  const nextLine: string | null = status === "running"
    ? (nextActionFor(currentStage, run.plan) || null)
    : status === "needs_input" || status === "waiting" || status === "blocked"
        ? "Resume from the controls below."
        : null;

  return {
    status,
    progressPct,
    currentStage,
    currentStageLabel: STAGE_LABEL[currentStage],
    activitySummary,
    completedMilestones,
    currentMilestone,
    upcomingMilestones,
    nextAction: nextActionFor(currentStage, run.plan),
    blockerMessage,
    metrics: {
      steps: run.current_step ?? steps.length,
      cost: Number(run.cost_usd) || 0,
      tokensIn: run.tokens_in ?? 0,
      tokensOut: run.tokens_out ?? 0,
      elapsed: elapsedString(run),
    },
    rawCounts,
    story: {
      understood: understoodLine,
      checked: checkedLine,
      found: foundLine,
      now: nowLine,
      next: nextLine,
    },
  };
}
