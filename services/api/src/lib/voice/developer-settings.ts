import { z } from "zod";
import pool, { query } from "../db.js";
import { config } from "../config/env.js";

export const DeveloperSettingsSchema = z.object({
  router_model: z.string().trim().min(1).max(160),
  jobs_enabled: z.boolean(),
  job_timeout_seconds: z.number().int().min(10).max(259200),
  job_concurrency: z.number().int().min(1).max(8),
}).strict();
const PatchSchema = DeveloperSettingsSchema.partial().refine(
  value => Object.keys(value).length > 0, "Choose at least one setting",
);
export type DeveloperSettings = z.infer<typeof DeveloperSettingsSchema>;
export class DeveloperInputError extends Error {}

function defaults(): DeveloperSettings {
  return {
    router_model: config.SANDY_VOICE_ROUTER_MODEL ?? "claude-haiku",
    jobs_enabled: config.SANDY_VOICE_JOBS_ENABLED ?? false,
    job_timeout_seconds: config.SANDY_VOICE_JOB_TIMEOUT_SECONDS ?? 1800,
    job_concurrency: config.SANDY_VOICE_JOB_CONCURRENCY ?? 2,
  };
}
function decode(value: unknown): DeveloperSettings {
  if (value === null || value === undefined) return defaults();
  const parsed = DeveloperSettingsSchema.safeParse(value);
  if (!parsed.success) throw new Error("Stored Sandy settings are invalid");
  return parsed.data;
}
export function parseDeveloperPatch(value: unknown): Partial<DeveloperSettings> {
  const result = PatchSchema.safeParse(value);
  if (!result.success) throw new DeveloperInputError(
    "Use only router_model, jobs_enabled, job_timeout_seconds (10–259200), and job_concurrency (1–8).",
  );
  return result.data;
}
export async function getDeveloperSettings(): Promise<DeveloperSettings> {
  const result = await query<{ settings: unknown }>(
    "SELECT prefs->'sandy_developer' AS settings FROM user_preferences WHERE id=1",
  );
  return decode(result.rows[0]?.settings);
}
export async function getDeveloperRouting(): Promise<{ model: string; privacy?: "required" }> {
  const settings = await getDeveloperSettings();
  const result = await query<{ name: string; privacy_tier: string }>(
    "SELECT name,privacy_tier FROM model_registry WHERE name=$1 AND enabled=true", [settings.router_model],
  );
  const model = result.rows[0];
  // Never let a deleted/disabled explicit pick silently resolve to a paid default.
  if (!model) throw new Error("Selected Sandy model is unavailable");
  return { model: model.name, ...(model.privacy_tier === "local" ? { privacy: "required" as const } : {}) };
}
export async function saveDeveloperSettings(
  input: unknown,
  applyRuntime?: (settings: DeveloperSettings) => Promise<void>,
): Promise<DeveloperSettings> {
  const patch = parseDeveloperPatch(input);
  const client = await pool.connect();
  let previous: DeveloperSettings | undefined;
  let runtimeAttempted = false;
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO user_preferences(id,prefs) VALUES(1,'{}'::jsonb) ON CONFLICT(id) DO NOTHING");
    const current = await client.query<{ settings: unknown }>(
      "SELECT prefs->'sandy_developer' AS settings FROM user_preferences WHERE id=1 FOR UPDATE",
    );
    previous = decode(current.rows[0]?.settings);
    const settings = DeveloperSettingsSchema.parse({ ...previous, ...patch });
    const model = await client.query(
      "SELECT name FROM model_registry WHERE name=$1 AND enabled=true", [settings.router_model],
    );
    if (!model.rowCount) throw new DeveloperInputError("Choose an enabled model from the model list.");
    // jsonb_set preserves every unrelated dashboard preference. The row lock
    // serializes edits from separate devices without losing sibling settings.
    await client.query(
      "UPDATE user_preferences SET prefs=jsonb_set(prefs,'{sandy_developer}',$1::jsonb,true),updated_at=now() WHERE id=1",
      [JSON.stringify(settings)],
    );
    if (applyRuntime) {
      runtimeAttempted = true;
      await applyRuntime(settings);
    }
    await client.query("COMMIT");
    return settings;
  } catch (error) {
    // Restore runtime while the preference row remains locked, so another
    // successful editor cannot be overwritten by our compensation.
    if (runtimeAttempted && previous && applyRuntime) await applyRuntime(previous).catch(() => {});
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}
