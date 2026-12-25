import { query } from "./db.js";
import { checkExperiment } from "./experiments/engine.js";
import { getWorkstationManager } from "./workstation-manager.js";
import { logEvent } from "./observability/logger.js";
import { getAcceptedRecommendation, isHarnessRouterEnabled } from "./harness-recommendations.js";

export interface RoutingContext {
  assistantTier?: string;
  assistantModel?: string;
  modelOverride?: string;
  context?: string;
  inputTokenEstimate?: number;
  taskId?: string;
  subtaskId?: string;
  /** "required" pins resolution to privacy_tier='local' models only; the
   * router refuses to fall back to cloud and throws if no local model is
   * enabled. "preferred" prefers local but allows cloud fallback. */
  privacy?: "required" | "preferred";
  /** Capability tags the routing rule's `capabilities_required` condition
   * is matched against (e.g. ["code"]). Source-derivable from the
   * assistant or task; chat.ts populates it from the assistant row. */
  capabilities?: string[];
  /** Harness Lab task type (simple_chat, code_help, tool_use, …). When
   *  HARNESS_ROUTER_RECOMMENDATIONS_ENABLED=true AND a caller passes
   *  this, an accepted router_recommendations row for this task_type
   *  takes precedence over rule evaluation. Existing callers that
   *  leave this unset see no behavior change even with the flag on. */
  taskType?: string;
  /** When true, prefer cheap_model from the harness recommendation
   *  (if set). Has no effect when recommendations don't apply. */
  budgetMode?: boolean;
}

const LOCAL_FIRST_ENABLED = (process.env.LOCAL_FIRST_ENABLED ?? "true").toLowerCase() !== "false";

interface ModelEntry {
  name: string;
  provider: string;
  litellm_model: string;
  tier: string;
  capabilities: string[];
  input_cost_per_million: number;
  output_cost_per_million: number;
  max_tokens: number;
  fallback: string | null;
  enabled: boolean;
  requires_workstation: boolean;
  privacy_tier: string;
}

interface RuleEntry {
  name: string;
  priority: number;
  condition: Record<string, unknown>;
  action: Record<string, unknown>;
  enabled: boolean;
}

export interface RoutingResult {
  modelName: string;
  litellmModel: string;
  provider: string;
  reason: string;
  fallbackChain: string[];
  inputCostPerMillion: number;
  outputCostPerMillion: number;
  requiresWorkstation: boolean;
  privacyTier: string;
  /** Name of the routing rule that matched, if any. Used by the
   *  observability log entry. */
  matchedRule?: string;
  /** When the matched rule was a local_first rule, this is the cloud
   *  model named in `unavailable_fallback`. The slow-call escape uses it
   *  as the next entry in modelsToTry, AND logCost prices the savings
   *  column against this model at the actual token counts. */
  unavailableFallback?: string;
  /** Cloud-side cost reference for the savings calc - pulled from the
   *  unavailableFallback model row at routing time so the savings number
   *  is stable even if pricing changes between insert and read. */
  unavailableFallbackInputCostPerMillion?: number;
  unavailableFallbackOutputCostPerMillion?: number;
}

let modelCache: ModelEntry[] = [];
let ruleCache: RuleEntry[] = [];
let lastRefresh = 0;
const REFRESH_INTERVAL = 5 * 60 * 1000;

async function refreshCache(): Promise<void> {
  const now = Date.now();
  if (now - lastRefresh < REFRESH_INTERVAL && modelCache.length > 0) return;

  const models = await query<ModelEntry>(
    "SELECT name, provider, litellm_model, tier, capabilities, input_cost_per_million, output_cost_per_million, max_tokens, fallback, enabled, requires_workstation, privacy_tier FROM model_registry ORDER BY name"
  );
  modelCache = models.rows.map((r) => ({
    ...r,
    input_cost_per_million: Number(r.input_cost_per_million),
    output_cost_per_million: Number(r.output_cost_per_million),
  }));

  const rules = await query<RuleEntry>(
    "SELECT name, priority, condition, action, enabled FROM routing_rules WHERE enabled = true ORDER BY priority ASC"
  );
  ruleCache = rules.rows;
  lastRefresh = now;
}

// Opt-in / explicit-only models: reachable by an explicit routing rule or by
// name (findModel), but NEVER auto-selected as a generic tier default or a
// last-resort fallback. chatjimmy-nano is an experimental external demo tier
// (3-6bit quantized, ~6k input cap, XML-only tool emulation); it must serve
// ONLY the short, no-tool contexts its rules target, not the whole 'fast' tier.
const EXPLICIT_ONLY_MODELS = new Set<string>(["chatjimmy-nano"]);

function findModel(name: string, localOnly = false): ModelEntry | undefined {
  return modelCache.find((m) => m.name === name && m.enabled && (!localOnly || m.privacy_tier === "local"));
}

function findByTier(tier: string, localOnly = false): ModelEntry | undefined {
  return modelCache.find(
    (m) => m.tier === tier && m.enabled && !EXPLICIT_ONLY_MODELS.has(m.name) && (!localOnly || m.privacy_tier === "local"),
  );
}

function findAnyLocal(): ModelEntry | undefined {
  return modelCache.find((m) => m.enabled && m.privacy_tier === "local");
}

function matchesCondition(condition: Record<string, unknown>, ctx: RoutingContext): boolean {
  if (condition.always === true) return true;
  if (condition.context && condition.context !== ctx.context) return false;
  if (condition.max_input_tokens && (ctx.inputTokenEstimate ?? Infinity) > (condition.max_input_tokens as number)) return false;
  if (condition.assistant_tier && condition.assistant_tier !== ctx.assistantTier) return false;
  if (Array.isArray(condition.capabilities_required)) {
    const required = condition.capabilities_required as string[];
    const have = new Set(ctx.capabilities ?? []);
    for (const cap of required) {
      if (!have.has(cap)) return false;
    }
  }
  // Local-first rules are gated on three things: (a) the master switch is
  // on, (b) the workstation is currently AVAILABLE, (c) the request is
  // not privacy-required (privacy-required has its own dedicated path
  // and must never be re-routed by local_first - Hard Rule 7).
  if (condition.prefer_local === true) {
    if (!LOCAL_FIRST_ENABLED) return false;
    if (ctx.privacy === "required") return false;
    const wm = getWorkstationManager();
    if (!wm.isAvailable()) return false;
  }
  return true;
}

function buildFallbackChain(modelName: string, localOnly = false): string[] {
  const chain: string[] = [];
  const visited = new Set<string>();
  let current = modelName;

  while (true) {
    const model = findModel(current);
    if (!model?.fallback || visited.has(model.fallback)) break;
    const next = findModel(model.fallback);
    if (!next) break;
    if (localOnly && next.privacy_tier !== "local") break;
    visited.add(model.fallback);
    chain.push(model.fallback);
    current = model.fallback;
  }

  return chain;
}

export async function resolveModel(ctx: RoutingContext): Promise<RoutingResult> {
  await refreshCache();

  const localOnly = ctx.privacy === "required";

  // Model override bypasses routing - but Private Mode still vetoes a
  // non-local override.
  if (ctx.modelOverride) {
    const model = findModel(ctx.modelOverride, localOnly);
    if (model) {
      return {
        modelName: model.name,
        litellmModel: model.litellm_model,
        provider: model.provider,
        reason: "User model override",
        fallbackChain: buildFallbackChain(model.name, localOnly),
        inputCostPerMillion: model.input_cost_per_million,
        outputCostPerMillion: model.output_cost_per_million,
        requiresWorkstation: model.requires_workstation,
        privacyTier: model.privacy_tier,
      };
    }
    if (localOnly) {
      throw new Error(`Private Mode: model override '${ctx.modelOverride}' is not a local model`);
    }
    // Unknown override model - fall through to routing
  }

  // Harness Reliability Lab - accepted router recommendations.
  //
  // Double gate: env flag must be on AND caller must have provided
  // a taskType. Either off → skip and fall through to the legacy
  // rule loop below (zero behavior change for existing callers).
  //
  // Privacy: skipped under Private Mode entirely. Lab recommendations
  // are typically cloud models; pinning to local is a sacred bypass.
  if (!localOnly && ctx.taskType && isHarnessRouterEnabled()) {
    const { rec, error: recError } = await getAcceptedRecommendation(ctx.taskType);
    if (recError) {
      logEvent("warn", "router", "Harness recommendation lookup failed; falling back to rules", {
        taskId: ctx.taskId,
        subtaskId: ctx.subtaskId,
        metadata: {
          event: "harness_recommendation_error",
          task_type: ctx.taskType,
          error: recError,
        },
      });
    } else if (rec) {
      // Try winner → cheap (if budget mode) → fallback. We pick
      // FIRST whichever model is registered+enabled. If none of the
      // three resolve, we log and fall through to the legacy rule
      // loop rather than throw.
      const wantCheap = !!ctx.budgetMode && !!rec.cheap_model;
      const candidates: Array<{ kind: "winner" | "fallback" | "cheap"; name: string }> = [];
      if (wantCheap && rec.cheap_model) candidates.push({ kind: "cheap", name: rec.cheap_model });
      candidates.push({ kind: "winner", name: rec.winning_model });
      if (rec.fallback_model) candidates.push({ kind: "fallback", name: rec.fallback_model });

      let chosen: { entry: ModelEntry; kind: "winner" | "fallback" | "cheap" } | null = null;
      for (const cand of candidates) {
        const entry = findModel(cand.name);
        // Explicit-only models (e.g. chatjimmy-nano) must never become a generic
        // per-task-type default via an accepted recommendation; they are
        // reachable only by their named rules or an explicit pin.
        if (entry && entry.enabled && !EXPLICIT_ONLY_MODELS.has(entry.name)) { chosen = { entry, kind: cand.kind }; break; }
      }

      if (chosen) {
        const fallbackChain = buildFallbackChain(chosen.entry.name, false);
        // Splice the rec's secondary preferences ahead of the
        // model's own registry-defined fallback so the chain
        // reflects the operator's intent.
        const extras: string[] = [];
        if (chosen.kind !== "winner") extras.push(rec.winning_model);
        if (rec.fallback_model && chosen.kind !== "fallback") extras.push(rec.fallback_model);
        const dedupedChain = [...extras, ...fallbackChain].filter((n, i, arr) => arr.indexOf(n) === i && n !== chosen!.entry.name);

        logEvent("info", "router", `Routing decision: harness recommendation '${ctx.taskType}' → ${chosen.entry.name}`, {
          taskId: ctx.taskId,
          subtaskId: ctx.subtaskId,
          metadata: {
            event: "routing_decision",
            requested_model: ctx.modelOverride ?? "auto",
            matched_rule: `harness:${ctx.taskType}`,
            workstation_available: getWorkstationManager().isAvailable(),
            routed_model: chosen.entry.name,
            harness_recommendation: true,
            harness_choice_kind: chosen.kind,
            harness_winning_model: rec.winning_model,
            harness_fallback_model: rec.fallback_model,
            harness_cheap_model: rec.cheap_model,
            budget_mode: !!ctx.budgetMode,
            reason: rec.reason ?? null,
          },
        });

        return {
          modelName: chosen.entry.name,
          litellmModel: chosen.entry.litellm_model,
          provider: chosen.entry.provider,
          reason: `Harness recommendation (${chosen.kind}) for ${ctx.taskType}`,
          fallbackChain: dedupedChain,
          inputCostPerMillion: chosen.entry.input_cost_per_million,
          outputCostPerMillion: chosen.entry.output_cost_per_million,
          requiresWorkstation: chosen.entry.requires_workstation,
          privacyTier: chosen.entry.privacy_tier,
          matchedRule: `harness:${ctx.taskType}`,
        };
      }

      // Recommendation found but every named model was unavailable.
      // Log and fall through to legacy rules so the user still gets
      // *some* routing decision instead of an error.
      logEvent("warn", "router", `Harness recommendation for '${ctx.taskType}' had no available models; falling back to rules`, {
        taskId: ctx.taskId,
        subtaskId: ctx.subtaskId,
        metadata: {
          event: "harness_recommendation_unavailable",
          task_type: ctx.taskType,
          tried: candidates.map((c) => c.name),
        },
      });
    }
  }

  // Evaluate rules
  for (const rule of ruleCache) {
    if (!matchesCondition(rule.condition, ctx)) continue;

    let action = rule.action;

    // Check for routing experiment on this rule
    if (ctx.taskId) {
      const routingExp = await checkExperiment("routing", rule.name, ctx.taskId);
      if (routingExp && routingExp.variant === "b") {
        const override = routingExp.modification as { model?: string; tier?: string; rule_action?: Record<string, unknown> };
        action = override.rule_action ?? override;
      }
    }

    let model: ModelEntry | undefined;

    if (action.model) {
      model = findModel(action.model as string, localOnly);
    } else if (action.tier) {
      model = findByTier(action.tier as string, localOnly);
    } else if (action.use_assistant_tier) {
      model = findByTier(ctx.assistantTier ?? "balanced", localOnly);
    }

    if (model) {
      // If the rule names an unavailable_fallback (local_first rules
      // always do), splice it into the front of the fallback chain so
      // the slow-call escape and workstation-down passthrough both use
      // it. Also capture the fallback's pricing for the savings calc.
      const ruleFallback = typeof action.unavailable_fallback === "string" ? action.unavailable_fallback : undefined;
      let fallbackChain = buildFallbackChain(model.name, localOnly);
      let fallbackInputCost: number | undefined;
      let fallbackOutputCost: number | undefined;
      if (ruleFallback) {
        const fallbackEntry = findModel(ruleFallback);
        if (fallbackEntry) {
          fallbackChain = [ruleFallback, ...fallbackChain.filter((n) => n !== ruleFallback)];
          fallbackInputCost = fallbackEntry.input_cost_per_million;
          fallbackOutputCost = fallbackEntry.output_cost_per_million;
        }
      }

      logEvent("info", "router", `Routing decision: rule '${rule.name}' → ${model.name}`, {
        taskId: ctx.taskId,
        subtaskId: ctx.subtaskId,
        metadata: {
          event: "routing_decision",
          requested_model: ctx.modelOverride ?? "auto",
          matched_rule: rule.name,
          workstation_available: getWorkstationManager().isAvailable(),
          routed_model: model.name,
          privacy_required: ctx.privacy === "required",
          requires_workstation: model.requires_workstation,
          unavailable_fallback: ruleFallback ?? null,
        },
      });

      return {
        modelName: model.name,
        litellmModel: model.litellm_model,
        provider: model.provider,
        reason: (action.reason as string) ?? rule.name,
        fallbackChain,
        inputCostPerMillion: model.input_cost_per_million,
        outputCostPerMillion: model.output_cost_per_million,
        requiresWorkstation: model.requires_workstation,
        privacyTier: model.privacy_tier,
        matchedRule: rule.name,
        unavailableFallback: ruleFallback,
        unavailableFallbackInputCostPerMillion: fallbackInputCost,
        unavailableFallbackOutputCostPerMillion: fallbackOutputCost,
      };
    }
  }

  // Absolute fallback. In Private Mode this must stay on local models, and
  // we throw a clear error if none is enabled rather than silently falling
  // back to cloud.
  if (localOnly) {
    const local = findAnyLocal();
    if (!local) {
      throw new Error("Private Mode: no local model is enabled in the registry");
    }
    return {
      modelName: local.name,
      litellmModel: local.litellm_model,
      provider: local.provider,
      reason: "Private Mode fallback (local-only)",
      fallbackChain: buildFallbackChain(local.name, true),
      inputCostPerMillion: local.input_cost_per_million,
      outputCostPerMillion: local.output_cost_per_million,
      requiresWorkstation: local.requires_workstation,
      privacyTier: local.privacy_tier,
    };
  }

  const fallbackName = ctx.assistantModel ?? "claude-sonnet";
  const fallbackModel = findModel(fallbackName) ?? modelCache.find((m) => m.enabled && !EXPLICIT_ONLY_MODELS.has(m.name));
  if (fallbackModel) {
    return {
      modelName: fallbackModel.name,
      litellmModel: fallbackModel.litellm_model,
      provider: fallbackModel.provider,
      reason: "Absolute fallback",
      fallbackChain: buildFallbackChain(fallbackModel.name),
      inputCostPerMillion: fallbackModel.input_cost_per_million,
      outputCostPerMillion: fallbackModel.output_cost_per_million,
      requiresWorkstation: fallbackModel.requires_workstation,
      privacyTier: fallbackModel.privacy_tier,
    };
  }

  throw new Error("No available model found");
}

/**
 * Startup-time validation: every routing rule's `model` and
 * `unavailable_fallback` must reference a model that exists in
 * model_registry. Hard Rule 6 - surface failures loudly. Throws on the
 * first dangling reference so the API container fails fast on boot
 * rather than 30s into the first chat.
 *
 * Called from index.ts on startup after refreshCache.
 */
export async function validateRoutingRulesAtStartup(): Promise<void> {
  await refreshCache();
  const knownModels = new Set(modelCache.map((m) => m.name));
  const dangling: string[] = [];
  let preferLocalCount = 0;

  for (const rule of ruleCache) {
    const action = rule.action ?? {};
    const model = (action as Record<string, unknown>).model;
    const fallback = (action as Record<string, unknown>).unavailable_fallback;
    if (typeof model === "string" && !knownModels.has(model)) {
      dangling.push(`rule '${rule.name}' references model '${model}' which is not in model_registry`);
    }
    if (typeof fallback === "string" && !knownModels.has(fallback)) {
      dangling.push(`rule '${rule.name}' references unavailable_fallback '${fallback}' which is not in model_registry`);
    }
    if ((rule.condition as Record<string, unknown>)?.prefer_local === true) preferLocalCount++;
  }

  if (dangling.length > 0) {
    throw new Error(`Routing rule validation failed:\n  ${dangling.join("\n  ")}`);
  }

  logEvent("info", "router", "Routing rules validated at startup", {
    metadata: {
      total_rules: ruleCache.length,
      prefer_local_rules: preferLocalCount,
      local_first_enabled: LOCAL_FIRST_ENABLED,
    },
  });
}

export interface ModelMetadata {
  name: string;
  requiresWorkstation: boolean;
  privacyTier: string;
  provider: string;
}

/**
 * Look up workstation/privacy metadata for an explicit model name. Used by
 * call sites that pin a model directly (bypassing the router) but still need
 * to know whether the model is workstation-bound.
 */
export async function getModelMetadata(name: string): Promise<ModelMetadata | null> {
  await refreshCache();
  const entry = modelCache.find((m) => m.name === name);
  if (!entry) return null;
  return {
    name: entry.name,
    requiresWorkstation: entry.requires_workstation,
    privacyTier: entry.privacy_tier,
    provider: entry.provider,
  };
}

export function calculateCost(inputCostPerMillion: number, outputCostPerMillion: number, inputTokens: number, outputTokens: number): number {
  return (inputTokens * inputCostPerMillion + outputTokens * outputCostPerMillion) / 1_000_000;
}

/** Optional fields for error-row inserts. Caller passes status='error'
 *  + errorClass + errorMessage when capturing a failed attempt. The
 *  zero-cost / zero-token contract on error rows is enforced by the
 *  caller (pass 0 for input/output/cost) so SUM-based queries that
 *  somehow miss the WHERE status='success' filter still aggregate
 *  correctly - belt-and-suspenders per Brain. */
export interface LogCostExtras {
  status?: "success" | "error";
  errorClass?: string | null;
  errorMessage?: string | null;
}

export async function logCost(
  modelName: string,
  provider: string,
  inputTokens: number,
  outputTokens: number,
  costUsd: number,
  latencyMs: number,
  context: string | null,
  taskId: string | null,
  subtaskId: string | null,
  fallbackFrom: string | null,
  assistantSlug: string | null = null,
  cloudEquivalentCostUsd: number | null = null,
  extras?: LogCostExtras,
): Promise<void> {
  const status = extras?.status ?? "success";
  const errorClass = extras?.errorClass ?? null;
  // Truncate at 1000 chars so a multi-megabyte stack trace can't blow
  // up the row. Detector 3 only needs the class + a short message
  // for grouping; full traces still go to logEvent → Loki.
  const errorMessage = extras?.errorMessage
    ? extras.errorMessage.length > 1000
      ? extras.errorMessage.slice(0, 1000)
      : extras.errorMessage
    : null;
  await query(
    `INSERT INTO cost_log (task_id, subtask_id, model_name, model_provider, input_tokens, output_tokens, cost_usd, latency_ms, context, fallback_from, assistant_slug, cloud_equivalent_cost_usd, status, error_class, error_message)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [taskId, subtaskId, modelName, provider, inputTokens, outputTokens, costUsd, latencyMs, context, fallbackFrom, assistantSlug, cloudEquivalentCostUsd, status, errorClass, errorMessage]
  );
}
