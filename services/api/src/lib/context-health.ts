/**
 * Context-rot health metric. Thresholds are percentages so the same
 * green/yellow/red zones apply to a 128K-window model and a 1M-window
 * model - never hardcode absolute token counts.
 *
 * Token utilization is the load-bearing signal. Tool-result density
 * and self-correction frequency are heuristic side-channels that bump
 * the overall state when they cross their own thresholds - picked up
 * via cheap content scans of recent assistant turns. The composite
 * `state` is the worst of all signals, and `dominant_signal` names
 * which one is driving it (for the UI tooltip).
 *
 * Drift (embedding similarity between earliest and latest turns) is
 * deliberately unwired - message-level embeddings aren't persisted
 * yet, and embedding the entire conversation per health request
 * would cost more than the feature is worth at this stage.
 */

export type ContextHealthState = "green" | "yellow" | "red";

export interface ContextHealthThresholds {
  green: number;
  yellow: number;
  red: number;
}

export interface SignalStats {
  state: ContextHealthState;
  value: number;
  thresholds: ContextHealthThresholds;
  details?: Record<string, number>;
}

export interface ContextHealth {
  state: ContextHealthState;
  tokensUsed: number;
  contextWindow: number;
  percentUsed: number;
  thresholds: ContextHealthThresholds;
  signals: {
    tokens: SignalStats;
    tool_density: SignalStats;
    self_correction: SignalStats;
    drift: SignalStats | null;
  };
  dominant_signal: "tokens" | "tool_density" | "self_correction" | "drift";
}

export const DEFAULT_THRESHOLDS: ContextHealthThresholds = {
  green: 25,
  yellow: 60,
  red: 100,
};

// Signal-specific thresholds. tool_density and self_correction are
// percentages of assistant-turn occurrences (0-100), not tokens.
export const TOOL_DENSITY_THRESHOLDS: ContextHealthThresholds = {
  green: 40,
  yellow: 70,
  red: 100,
};
export const SELF_CORRECTION_THRESHOLDS: ContextHealthThresholds = {
  green: 10,
  yellow: 25,
  red: 100,
};
// Topic-drift thresholds. The metric is 100 × (1 - Jaccard) of the
// content-word sets between the first and most-recent user turns.
// A normal long conversation drifts somewhat; the green band is wide
// to avoid false-positiving every multi-topic chat. A truly different
// topic (almost no shared words) lands at >80.
export const DRIFT_THRESHOLDS: ContextHealthThresholds = {
  green: 60,
  yellow: 85,
  red: 100,
};

const STATE_RANK: Record<ContextHealthState, number> = { green: 0, yellow: 1, red: 2 };
const RANK_STATE: ContextHealthState[] = ["green", "yellow", "red"];

function classify(value: number, t: ContextHealthThresholds): ContextHealthState {
  if (value < t.green) return "green";
  if (value < t.yellow) return "yellow";
  return "red";
}

function worst(states: ContextHealthState[]): ContextHealthState {
  return RANK_STATE[Math.max(...states.map((s) => STATE_RANK[s]))];
}

export interface ComputeContextHealthArgs {
  tokensUsed: number;
  contextWindow: number;
  overrides?: Partial<ContextHealthThresholds>;
}

export function computeContextHealth(args: ComputeContextHealthArgs): {
  state: ContextHealthState;
  tokensUsed: number;
  contextWindow: number;
  percentUsed: number;
  thresholds: ContextHealthThresholds;
} {
  const tokensUsed = Math.max(0, Math.floor(args.tokensUsed));
  const contextWindow = Math.max(1, Math.floor(args.contextWindow));

  const thresholds: ContextHealthThresholds = {
    green: args.overrides?.green ?? DEFAULT_THRESHOLDS.green,
    yellow: args.overrides?.yellow ?? DEFAULT_THRESHOLDS.yellow,
    red: args.overrides?.red ?? DEFAULT_THRESHOLDS.red,
  };

  const rawPercent = (tokensUsed / contextWindow) * 100;
  const percentUsed = Math.min(100, Math.round(rawPercent * 10) / 10);
  const state = classify(percentUsed, thresholds);

  return { state, tokensUsed, contextWindow, percentUsed, thresholds };
}

// Tool-result density: fraction of assistant turns that involved at
// least one tool call. The accurate path uses the persisted
// tool_call_count column (migration 094); the code-block heuristic
// is the fallback for rows that landed before the column existed.
// This way historical conversations don't suddenly read "0% tools"
// just because their counts default to zero.
export function computeToolDensity(
  messages: Array<{ role: string; content: string; tool_call_count?: number | null }>,
): SignalStats {
  const assistant = messages.filter((m) => m.role === "assistant");
  if (assistant.length === 0) {
    return { state: "green", value: 0, thresholds: TOOL_DENSITY_THRESHOLDS, details: { n_total: 0, n_with_tools: 0 } };
  }
  const withTools = assistant.filter((m) => {
    const c = m.tool_call_count;
    if (typeof c === "number" && c > 0) return true;
    if (typeof c === "number") return false; // recorded zero - trust it
    return /```/.test(m.content); // pre-column row → fall back to heuristic
  }).length;
  const value = Math.round((withTools / assistant.length) * 1000) / 10;
  return {
    state: classify(value, TOOL_DENSITY_THRESHOLDS),
    value,
    thresholds: TOOL_DENSITY_THRESHOLDS,
    details: { n_total: assistant.length, n_with_tools: withTools },
  };
}

// Self-correction heuristic: how often the assistant rolls back its
// own answer. High frequency is a strong signal that earlier context
// is misleading the model and a fresh start would help. Patterns are
// plain phrases - case-insensitive, no fancy NLP. Stops at the first
// match per message so two phrases in one reply don't double-count.
const CORRECTION_PATTERNS = [
  /\bwait,?\s+actually\b/i,
  /\bi\s+was\s+wrong\b/i,
  /\blet me correct\b/i,
  /\bi\s+made\s+a\s+mistake\b/i,
  /\bscratch that\b/i,
  /\bcorrection:?\b/i,
  /\bto be more accurate\b/i,
  /\bon\s+second\s+thought\b/i,
];
// Topic drift: how different is the latest user request from the
// earliest one? We use Jaccard distance over content-word sets - a
// cheap, deterministic, embedding-free signal. It doesn't catch
// semantic drift ("car" vs "automobile" looks like full drift) but
// it reliably catches gross topic shifts ("python bug" → "dinner
// recipes"), which is the rot pattern we care about.
//
// A real embeddings-based drift signal is the v2 upgrade; this v1
// ships today without new infrastructure. Stopwords are dropped so
// "the/a/and/etc" don't mask the actual content vocabulary.
const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "if", "then", "is", "are", "was", "were", "be",
  "been", "being", "to", "of", "in", "on", "at", "for", "with", "by", "from", "as", "it",
  "its", "this", "that", "these", "those", "i", "you", "we", "he", "she", "they", "them",
  "my", "your", "our", "their", "do", "does", "did", "can", "could", "would", "should",
  "have", "has", "had", "will", "shall", "may", "might", "must", "not", "no", "yes",
  "so", "very", "just", "only", "also", "too", "more", "most", "much", "many", "some",
  "any", "all", "any", "what", "which", "who", "whom", "whose", "when", "where", "why",
  "how", "there", "here", "now", "then",
]);

function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  const matches = text.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g);
  if (!matches) return out;
  for (const w of matches) {
    if (!STOPWORDS.has(w)) out.add(w);
  }
  return out;
}

export function computeDrift(messages: Array<{ role: string; content: string }>): SignalStats | null {
  const userMsgs = messages.filter((m) => m.role === "user");
  // Drift is meaningless until the user has sent at least two turns.
  if (userMsgs.length < 2) {
    return null;
  }
  const first = tokenize(userMsgs[0].content);
  const last = tokenize(userMsgs[userMsgs.length - 1].content);
  if (first.size === 0 || last.size === 0) {
    return { state: "green", value: 0, thresholds: DRIFT_THRESHOLDS, details: { first_words: first.size, last_words: last.size } };
  }
  let intersect = 0;
  for (const w of last) if (first.has(w)) intersect++;
  const union = first.size + last.size - intersect;
  const similarity = union === 0 ? 1 : intersect / union;
  const value = Math.round((1 - similarity) * 1000) / 10;
  return {
    state: classify(value, DRIFT_THRESHOLDS),
    value,
    thresholds: DRIFT_THRESHOLDS,
    details: { first_words: first.size, last_words: last.size, shared_words: intersect },
  };
}

export function computeSelfCorrection(messages: Array<{ role: string; content: string }>): SignalStats {
  const assistant = messages.filter((m) => m.role === "assistant");
  if (assistant.length === 0) {
    return { state: "green", value: 0, thresholds: SELF_CORRECTION_THRESHOLDS, details: { n_total: 0, n_corrections: 0 } };
  }
  let hits = 0;
  for (const m of assistant) {
    if (CORRECTION_PATTERNS.some((re) => re.test(m.content))) hits++;
  }
  const value = Math.round((hits / assistant.length) * 1000) / 10;
  return {
    state: classify(value, SELF_CORRECTION_THRESHOLDS),
    value,
    thresholds: SELF_CORRECTION_THRESHOLDS,
    details: { n_total: assistant.length, n_corrections: hits },
  };
}

export interface ComputeConversationHealthArgs {
  tokensUsed: number;
  contextWindow: number;
  overrides?: Partial<ContextHealthThresholds>;
  messages: Array<{ role: string; content: string; tool_call_count?: number | null }>;
}

export function computeConversationHealth(args: ComputeConversationHealthArgs): ContextHealth {
  const base = computeContextHealth({
    tokensUsed: args.tokensUsed,
    contextWindow: args.contextWindow,
    overrides: args.overrides,
  });

  const tokens: SignalStats = {
    state: base.state,
    value: base.percentUsed,
    thresholds: base.thresholds,
  };
  const toolDensity = computeToolDensity(args.messages);
  const selfCorrection = computeSelfCorrection(args.messages);
  const drift = computeDrift(args.messages);

  const states: ContextHealthState[] = [tokens.state, toolDensity.state, selfCorrection.state];
  if (drift) states.push(drift.state);
  const overallState = worst(states);

  type Named = { name: ContextHealth["dominant_signal"]; state: ContextHealthState };
  const ranked: Named[] = [
    { name: "tokens", state: tokens.state },
    { name: "tool_density", state: toolDensity.state },
    { name: "self_correction", state: selfCorrection.state },
  ];
  if (drift) ranked.push({ name: "drift", state: drift.state });
  ranked.sort((a, b) => STATE_RANK[b.state] - STATE_RANK[a.state]);
  const dominant = ranked[0].name;

  return {
    state: overallState,
    tokensUsed: base.tokensUsed,
    contextWindow: base.contextWindow,
    percentUsed: base.percentUsed,
    thresholds: base.thresholds,
    signals: { tokens, tool_density: toolDensity, self_correction: selfCorrection, drift },
    dominant_signal: dominant,
  };
}
