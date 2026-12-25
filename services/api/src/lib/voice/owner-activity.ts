import { query } from "../db.js";
import { OWNER_TIME_ZONE } from "./sandy-lines.js";

/**
 * How much the owner has talked to Sandy today, and when they last did, before this turn.
 * Registered diagnostic conversations are excluded so test replays never count as the owner.
 */
export async function ownerActivity(before: Date, execute: typeof query = query): Promise<{ earlierToday: number; previousAt: Date | null }> {
  const result = await execute<{ earlier_today: string; previous_at: Date | null }>(`
    SELECT count(*) FILTER (WHERE v.created_at >= (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1)) AS earlier_today,
           max(v.created_at) AS previous_at
    FROM voice_audit v
    WHERE v.event='request' AND v.created_at < $2 AND v.created_at > $2::timestamptz - interval '60 days'
      AND NOT EXISTS (SELECT 1 FROM voice_audit d WHERE d.event='diagnostic_registered' AND d.session_id=v.session_id AND d.source=v.source)
  `, [OWNER_TIME_ZONE, before]);
  const row = result.rows[0];
  return { earlierToday: Number(row?.earlier_today ?? 0), previousAt: row?.previous_at ? new Date(row.previous_at) : null };
}

/** The route of the previous turn in this conversation: the latest decision or outcome that named one. */
export async function lastAction(source: string, session: string | undefined, before: Date, execute: typeof query = query): Promise<{ route: string | null; situation: string | null; asked: string | null; at: Date } | null> {
  if (!session) return null;
  const result = await execute<{ route: string | null; situation: string | null; asked: string | null; at: Date }>(`
    SELECT details->>'route' AS route, details->>'situation' AS situation, details->>'asked' AS asked, created_at AS at FROM voice_audit
    WHERE source=$1 AND session_id=$2 AND created_at < $3 AND event IN ('decision','outcome') AND details ? 'route'
    ORDER BY created_at DESC LIMIT 1
  `, [source, session, before]);
  return result.rows[0] ?? null;
}
