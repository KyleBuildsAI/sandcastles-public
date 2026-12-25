/**
 * Sub-agent derivation for the Kanban view.
 *
 * Pure module. Inputs are the run's plan + steps + lifecycle state;
 * output is one SubAgent per plan item with a role, status, and
 * dependency chain inferred from the data we already have. No
 * schema change today - when a real `sub_agents` table lands, the
 * derivation flips to a SELECT with the same output shape and the
 * Kanban component renders unchanged.
 *
 * Role inference is deterministic keyword-matching on the plan
 * item's description. The role only drives the icon + lane color;
 * the agent's actual behavior is unchanged. We don't fake distinct
 * "agent runs" - every sub-agent here represents a real plan item
 * the runner will execute.
 */

export type SubAgentRole =
  | "researcher"
  | "evaluator"
  | "synthesizer"
  | "fact_checker"
  | "tool_operator"
  | "browser"
  | "generalist";

export type SubAgentStatus =
  | "planned"      // plan item exists, no steps yet
  | "ready"        // dependencies satisfied, runner picks it up next
  | "running"      // current plan item OR has unfinished steps
  | "waiting"      // run is awaiting_input AND this item is the active one (folds blocker too)
  | "done";        // plan item.status === "done"

export interface SubAgent {
  id: string;            // plan item key
  role: SubAgentRole;
  title: string;         // short label (first 60 chars of description)
  objective: string;     // full description
  status: SubAgentStatus;
  dependsOn: string[];   // ids of predecessor plan items
  summary: string | null; // truncated result when done
  blocker: string | null; // user-safe blocker message when waiting
  stepIds: string[];     // step ids whose action.plan_item matches
  /** Position in the original plan order - drives column ordering
   *  within a column when multiple cards land in the same status. */
  index: number;
}

/** Map a plan item description to a sub-agent role via keyword
 *  match. Order matters - earlier patterns win on ties. Falls back
 *  to "generalist" so every plan item gets a card. */
function inferRole(description: string): SubAgentRole {
  const d = description.toLowerCase();
  if (/\b(research|search|gather|find|discover|investigate|look\s+up|survey)\b/.test(d)) return "researcher";
  if (/\b(evaluate|compare|assess|analyze|score|rank|judge|prioritize)\b/.test(d)) return "evaluator";
  if (/\b(verify|confirm|fact[-\s]?check|validate|cross[-\s]?check|double[-\s]?check)\b/.test(d)) return "fact_checker";
  if (/\b(synthes|summari[sz]e|combine|merge|consolidate|unify|aggregate|draft|write|compose|generate|produce|deliver|report)\b/.test(d)) return "synthesizer";
  if (/\b(browse|fetch|scrape|crawl|read\s+url|open\s+page|visit)\b/.test(d)) return "browser";
  if (/\b(call|invoke|run\s+tool|execute|trigger|api|tool[-\s]?call)\b/.test(d)) return "tool_operator";
  return "generalist";
}

interface RawPlanItem {
  key: string;
  description: string;
  status: string;
  result?: string;
  /** Optional explicit dependencies. When absent we infer a sequential
   *  chain (item N depends on item N-1) - the safest default for the
   *  current planner output, which produces ordered checklists. */
  depends_on?: string[];
}

interface RawStep {
  id: string;
  phase: string;
  action: unknown;
  status: string;
}

export function deriveSubAgents(opts: {
  planItems: RawPlanItem[];
  steps: RawStep[];
  runStatus: string;
  blockerMessage: string | null;
  currentPlanItemKey: string | null;
}): SubAgent[] {
  const { planItems, steps, runStatus, blockerMessage, currentPlanItemKey } = opts;
  if (planItems.length === 0) return [];

  // Group step ids by plan item key - drives the per-card step list
  // in the expand drawer + lets us tell "ready" from "running".
  const stepsByItem = new Map<string, string[]>();
  for (const s of steps) {
    const key = (s.action as { plan_item?: string } | null | undefined)?.plan_item;
    if (typeof key !== "string") continue;
    if (!stepsByItem.has(key)) stepsByItem.set(key, []);
    stepsByItem.get(key)!.push(s.id);
  }

  // Resolve dependencies. Pre-fix this defaulted to "every item
  // depends on the previous one" - fine for strictly sequential
  // plans but it lied about parallelism for plans where items are
  // independent (e.g. "Research X" + "Research Y" + "Research Z").
  //
  // New strategy:
  //   1. Explicit `depends_on` always wins.
  //   2. Otherwise, infer from description keywords. Items that
  //      reference earlier work ("after", "based on", "using
  //      results from", "once X is done") chain to the previous
  //      item. Items without those signals are treated as
  //      independent → no dependency edge → "Parallel-ready" badge.
  //   3. Items that explicitly reference another plan item by name
  //      get an edge to that item.
  const SEQUENTIAL_KEYWORDS = /\b(after|based on|using (the )?results?|using (the )?output|once (the )?(previous|above|prior)|then|next|finally|combine|synthes|aggregate|merge)\b/i;
  const dependsOnFor = (item: RawPlanItem, idx: number): string[] => {
    if (Array.isArray(item.depends_on) && item.depends_on.length > 0) {
      return item.depends_on.filter((d) => planItems.some((p) => p.key === d));
    }
    if (idx === 0) return [];
    const desc = item.description ?? "";
    if (SEQUENTIAL_KEYWORDS.test(desc)) return [planItems[idx - 1].key];
    // Items that explicitly mention the previous item's key (e.g.
    // "step_1") get an edge to it. Conservative substring match.
    const prevKey = planItems[idx - 1].key;
    if (prevKey && desc.toLowerCase().includes(prevKey.toLowerCase())) return [prevKey];
    // Default: independent. Empty deps array → Parallel-ready badge
    // + the future scheduler can run it alongside siblings.
    return [];
  };

  return planItems.map((item, idx): SubAgent => {
    const itemSteps = stepsByItem.get(item.key) ?? [];
    const role = inferRole(item.description);
    const isCurrent = currentPlanItemKey === item.key;
    const isWaiting = isCurrent && (runStatus === "awaiting_input" || runStatus === "paused");

    let status: SubAgentStatus;
    if (item.status === "done") status = "done";
    else if (isWaiting) status = "waiting";
    else if (item.status === "in_progress" || itemSteps.length > 0 || isCurrent) status = "running";
    else if (idx === 0 || (planItems[idx - 1]?.status === "done")) status = "ready";
    else status = "planned";

    return {
      id: item.key,
      role,
      title: item.description.slice(0, 60).trim() + (item.description.length > 60 ? "…" : ""),
      objective: item.description,
      status,
      dependsOn: dependsOnFor(item, idx),
      summary: item.result ? item.result.slice(0, 240).trim() : null,
      blocker: status === "waiting" ? blockerMessage : null,
      stepIds: itemSteps,
      index: idx,
    };
  });
}

/** Column ordering used by the board. "blocked" intentionally folded
 *  into "waiting" - every blocked sub-agent is waiting on user input,
 *  so a separate column adds noise without information. */
export const KANBAN_COLUMNS: Array<{ status: SubAgentStatus; label: string }> = [
  { status: "planned",  label: "Planned" },
  { status: "ready",    label: "Ready" },
  { status: "running",  label: "Running" },
  { status: "waiting",  label: "Waiting" },
  { status: "done",     label: "Done" },
];
