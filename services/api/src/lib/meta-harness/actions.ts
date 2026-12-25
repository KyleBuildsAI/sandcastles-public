/**
 * Meta-harness executable actions: the whitelisted registry that turns a
 * recommendation from advice into an actual change.
 *
 * Safety model:
 *  - Only registry types execute - the LLM proposes {"type","params"} but
 *    arbitrary code/SQL is never run.
 *  - Params are strictly validated before execution.
 *  - Every type has a risk FLOOR: the effective risk of an actioned
 *    recommendation is max(model-claimed risk, floor), so a mislabeled
 *    "disable claude-opus / low risk" can never slip into auto-execution.
 *  - Low-risk actioned recs may auto-execute during the scheduled scan
 *    (when meta_harness_config.auto_apply_low_risk is on); medium/high
 *    always wait for an operator Apply.
 *
 * Adding an action = adding one registry entry. Keep execute() idempotent
 * and cheap; return a small JSON-serializable detail object for the audit
 * trail (stored in meta_harness_changes.execution_result).
 */
import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";

export type RiskLevel = "low" | "medium" | "high";

export interface RecommendationAction {
  type: string;
  params: Record<string, unknown>;
}

export interface ActionSpec {
  type: string;
  description: string;
  /** Human-readable params documentation, surfaced via GET /v1/meta-harness/actions. */
  params_doc: Record<string, string>;
  risk_floor: RiskLevel;
  /** Returns an error string, or null when params are valid. */
  validate(params: Record<string, unknown>): string | null;
  /** Executes the change; returns an audit detail object. Throws on failure. */
  execute(params: Record<string, unknown>): Promise<Record<string, unknown>>;
}

const RISK_ORDER: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };

export function maxRisk(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

export const ACTION_REGISTRY: Record<string, ActionSpec> = {
  "meta_harness.set_interval": {
    type: "meta_harness.set_interval",
    description: "Change how often the self-improvement scan runs.",
    params_doc: { interval_hours: "integer 1-720" },
    risk_floor: "low",
    validate(params) {
      const hours = Number(params.interval_hours);
      if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
        return "interval_hours must be an integer between 1 and 720";
      }
      return null;
    },
    async execute(params) {
      const { updateMetaHarnessConfig } = await import("./schedule.js");
      const config = await updateMetaHarnessConfig({ interval_hours: Number(params.interval_hours) });
      return { interval_hours: config.interval_hours };
    },
  },

  "skill.set_enabled": {
    type: "skill.set_enabled",
    description: "Enable or disable a skill by slug (e.g. one that keeps erroring).",
    params_doc: { slug: "existing skill slug", enabled: "boolean" },
    risk_floor: "medium",
    validate(params) {
      if (typeof params.slug !== "string" || !params.slug.trim()) return "slug is required";
      if (typeof params.enabled !== "boolean") return "enabled must be a boolean";
      return null;
    },
    async execute(params) {
      const result = await query<{ slug: string; enabled: boolean }>(
        `UPDATE skills SET enabled = $1 WHERE slug = $2 RETURNING slug, enabled`,
        [params.enabled, params.slug],
      );
      if (result.rows.length === 0) throw new Error(`Skill '${String(params.slug)}' not found`);
      return { slug: result.rows[0].slug, enabled: result.rows[0].enabled };
    },
  },

  "model.set_enabled": {
    type: "model.set_enabled",
    description: "Enable or disable a model in the registry (e.g. one that is failing health checks or burning cost).",
    params_doc: { name: "existing model_registry name", enabled: "boolean" },
    risk_floor: "high",
    validate(params) {
      if (typeof params.name !== "string" || !params.name.trim()) return "name is required";
      if (typeof params.enabled !== "boolean") return "enabled must be a boolean";
      return null;
    },
    async execute(params) {
      const result = await query<{ name: string; enabled: boolean }>(
        `UPDATE model_registry SET enabled = $1 WHERE name = $2 RETURNING name, enabled`,
        [params.enabled, params.name],
      );
      if (result.rows.length === 0) throw new Error(`Model '${String(params.name)}' not found`);
      return { name: result.rows[0].name, enabled: result.rows[0].enabled };
    },
  },

  "kairos.set_detector_param": {
    type: "kairos.set_detector_param",
    description: "Tune a KAIROS monitoring threshold (e.g. how many failures in a row before the system raises an alarm).",
    params_doc: {
      detector_id: "existing detector id",
      key: "existing config key for that detector",
      value: "new value - must match the key's declared type (integer/float/string/boolean)",
    },
    risk_floor: "medium",
    validate(params) {
      if (typeof params.detector_id !== "string" || !params.detector_id.trim()) return "detector_id is required";
      if (typeof params.key !== "string" || !params.key.trim()) return "key is required";
      if (params.value === undefined || params.value === null) return "value is required";
      const valueType = typeof params.value;
      if (valueType !== "number" && valueType !== "string" && valueType !== "boolean") {
        return "value must be a number, string, or boolean";
      }
      return null;
    },
    async execute(params) {
      const existing = await query<{ data_type: string }>(
        `SELECT data_type FROM kairos_detector_config WHERE detector_id = $1 AND key = $2`,
        [params.detector_id, params.key],
      );
      if (existing.rows.length === 0) {
        throw new Error(`Detector param '${String(params.detector_id)}.${String(params.key)}' not found`);
      }
      const dataType = existing.rows[0].data_type;
      const value = params.value;
      const typeOk =
        (dataType === "integer" && typeof value === "number" && Number.isInteger(value)) ||
        (dataType === "float" && typeof value === "number") ||
        (dataType === "string" && typeof value === "string") ||
        (dataType === "boolean" && typeof value === "boolean");
      if (!typeOk) throw new Error(`value must be ${dataType} for '${String(params.key)}'`);
      await query(
        `UPDATE kairos_detector_config SET value = $1, updated_at = NOW() WHERE detector_id = $2 AND key = $3`,
        [JSON.stringify(value), params.detector_id, params.key],
      );
      return { detector_id: params.detector_id, key: params.key, value };
    },
  },

  "routing_rule.set_enabled": {
    type: "routing_rule.set_enabled",
    description: "Turn an existing model-routing rule on or off - changes which AI model handles matching requests.",
    params_doc: { name: "existing routing rule name", enabled: "boolean" },
    risk_floor: "high",
    validate(params) {
      if (typeof params.name !== "string" || !params.name.trim()) return "name is required";
      if (typeof params.enabled !== "boolean") return "enabled must be a boolean";
      return null;
    },
    async execute(params) {
      const result = await query<{ name: string; enabled: boolean }>(
        `UPDATE routing_rules SET enabled = $1, updated_at = NOW() WHERE name = $2 RETURNING name, enabled`,
        [params.enabled, params.name],
      );
      if (result.rows.length === 0) throw new Error(`Routing rule '${String(params.name)}' not found`);
      return { name: result.rows[0].name, enabled: result.rows[0].enabled };
    },
  },

  "routing_rule.create": {
    type: "routing_rule.create",
    description: "Install a new model-routing rule - e.g. send cheap repetitive work to a faster model, or long documents to a big-context model.",
    params_doc: {
      name: "unique rule name (kebab-case)",
      description: "one plain-language sentence about what the rule does",
      priority: "integer 1-1000 (lower runs first)",
      condition: `object using only: always(true), context(string), max_input_tokens(number), assistant_tier(string), capabilities_required(string[]), prefer_local(true)`,
      action: `object with exactly one of model(string, must exist) / tier(string) / use_assistant_tier(true); optional unavailable_fallback(string), reason(string)`,
    },
    risk_floor: "high",
    validate(params) {
      if (typeof params.name !== "string" || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(params.name)) {
        return "name must be kebab-case, 3-64 chars";
      }
      if (typeof params.description !== "string" || !params.description.trim()) return "description is required";
      const priority = Number(params.priority);
      if (!Number.isInteger(priority) || priority < 1 || priority > 1000) return "priority must be an integer 1-1000";

      const condition = params.condition;
      if (condition === null || typeof condition !== "object" || Array.isArray(condition)) return "condition must be an object";
      const CONDITION_KEYS = new Set(["always", "context", "max_input_tokens", "assistant_tier", "capabilities_required", "prefer_local"]);
      for (const key of Object.keys(condition as Record<string, unknown>)) {
        if (!CONDITION_KEYS.has(key)) return `unknown condition key '${key}'`;
      }

      const action = params.action;
      if (action === null || typeof action !== "object" || Array.isArray(action)) return "action must be an object";
      const a = action as Record<string, unknown>;
      const ACTION_KEYS = new Set(["model", "tier", "use_assistant_tier", "unavailable_fallback", "reason"]);
      for (const key of Object.keys(a)) {
        if (!ACTION_KEYS.has(key)) return `unknown action key '${key}'`;
      }
      const targets = [a.model, a.tier, a.use_assistant_tier].filter((v) => v !== undefined);
      if (targets.length !== 1) return "action must set exactly one of model / tier / use_assistant_tier";
      return null;
    },
    async execute(params) {
      const a = params.action as Record<string, unknown>;
      if (typeof a.model === "string") {
        const model = await query(`SELECT 1 FROM model_registry WHERE name = $1 AND enabled = true`, [a.model]);
        if (model.rows.length === 0) throw new Error(`action.model '${a.model}' is not an enabled model`);
      }
      const inserted = await query<{ id: string; name: string }>(
        `INSERT INTO routing_rules (name, description, priority, condition, action, enabled)
         VALUES ($1, $2, $3, $4, $5, true)
         ON CONFLICT (name) DO NOTHING
         RETURNING id, name`,
        [params.name, params.description, Number(params.priority), JSON.stringify(params.condition), JSON.stringify(params.action)],
      );
      if (inserted.rows.length === 0) throw new Error(`Routing rule '${String(params.name)}' already exists`);
      return { id: inserted.rows[0].id, name: inserted.rows[0].name, priority: Number(params.priority) };
    },
  },
};

/** Structural + per-type validation. Returns an error string, or null when executable. */
export function validateAction(raw: unknown): string | null {
  if (raw === null || raw === undefined) return "action is missing";
  if (typeof raw !== "object" || Array.isArray(raw)) return "action must be an object";
  const action = raw as { type?: unknown; params?: unknown };
  if (typeof action.type !== "string") return "action.type must be a string";
  const spec = ACTION_REGISTRY[action.type];
  if (!spec) return `unknown action type '${action.type}'`;
  const params = action.params;
  if (params === undefined || params === null || typeof params !== "object" || Array.isArray(params)) {
    return "action.params must be an object";
  }
  return spec.validate(params as Record<string, unknown>);
}

export function actionRiskFloor(type: string): RiskLevel {
  return ACTION_REGISTRY[type]?.risk_floor ?? "high";
}

export interface ExecutionResult {
  ok: boolean;
  detail?: Record<string, unknown>;
  error?: string;
}

/** Validate + run an action. Never throws - failures come back as {ok:false}. */
export async function executeAction(raw: unknown): Promise<ExecutionResult> {
  const invalid = validateAction(raw);
  if (invalid) return { ok: false, error: invalid };
  const action = raw as RecommendationAction;
  try {
    const detail = await ACTION_REGISTRY[action.type].execute(action.params);
    logEvent("info", "meta-harness", `Executed action ${action.type}`, {
      metadata: { action: action.type, params: action.params, detail },
    });
    return { ok: true, detail };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logEvent("warn", "meta-harness", `Action ${action.type} failed: ${message}`, {
      metadata: { action: action.type, params: action.params },
    });
    return { ok: false, error: message };
  }
}

/**
 * Prompt-facing description of the registry so the extractor can tell the
 * model exactly what is executable. Kept here so a new registry entry is
 * automatically offered to the model.
 */
export function actionsPromptBlock(): string {
  const lines = Object.values(ACTION_REGISTRY).map((spec) => {
    const params = Object.entries(spec.params_doc).map(([k, v]) => `${k}: ${v}`).join(", ");
    return `- "${spec.type}" (risk floor: ${spec.risk_floor}) - ${spec.description} params: {${params}}`;
  });
  return lines.join("\n");
}
