import { query } from "../db.js";
import { config } from "../config/env.js";
import { checkTrust } from "../security/trust-rules.js";
import { getDeveloperSettings } from "./developer-settings.js";
import { getVoiceJob } from "./job-store.js";

export class VoiceJobGuardError extends Error {}

/** Re-read durable controls for this invocation. Trust is evaluated again on
 * rule changes, avoiding an allow audit every two seconds during long work. */
export function createVoiceJobGuard(id: string) {
  let lastVersion: string | undefined;
  return async (force = false) => {
    const verify = async () => {
    try {
      const record = await getVoiceJob(id);
      if (!record || record.status !== "running") throw new VoiceJobGuardError("The job is no longer running.");
      const settings = await getDeveloperSettings();
      if (!settings.jobs_enabled) throw new VoiceJobGuardError("Coding jobs were disabled. Saved work is retained.");
      const project = await query<{ slug: string }>(
        "SELECT slug FROM projects WHERE id=$1 AND NOT archived AND folder_path=$2", [record.project_id, record.folder_path]);
      if (project.rows.length !== 1) throw new VoiceJobGuardError("The original project changed or was archived. Saved work is retained.");
      if (record.worker === "claude" && (config.SANDY_CLAUDE_MONTHLY_LIMIT_USD ?? 0) <= 0)
        throw new VoiceJobGuardError("Claude coding jobs are disabled.");
      const version = await query<{ version: string }>(
        `SELECT md5(COALESCE(string_agg(concat_ws(':',id,scope,dimension,pattern,effect,revoked_at::text), '|' ORDER BY id),'')) AS version
         FROM trust_rules WHERE scope='always' OR (scope='project' AND project_id=$1) OR (scope='task' AND task_id=$2)`,
        [record.project_id, id]);
      const current = project.rows[0].slug + ":" + version.rows[0].version;
      if (force || current !== lastVersion) {
        const trust = await checkTrust({ tool: "voice_cli_job", source: project.rows[0].slug, action: "write",
          description: record.input_message }, { taskId: id, projectId: record.project_id });
        if (trust.decision === "deny" || trust.hardLimitTier)
          throw new VoiceJobGuardError("Current permission rules block this job. Saved work is retained.");
        lastVersion = current;
      }
      return settings;
    } catch (error) {
      if (error instanceof VoiceJobGuardError) throw error;
      throw new VoiceJobGuardError("Job permissions could not be verified. Saved work is retained.");
    }
    };
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([verify(),new Promise<never>((_resolve,reject)=>{
        timer=setTimeout(()=>reject(new VoiceJobGuardError("Job permissions could not be verified in time. Saved work is retained.")),5000);
      })]);
    } finally { if(timer)clearTimeout(timer); }
  };
}
