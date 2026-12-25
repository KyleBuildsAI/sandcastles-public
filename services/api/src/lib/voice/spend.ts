import { query } from "../db.js";

export type SpendPeriod = "today" | "month";
export interface Spend { spent: number; budget: number | null }

/**
 * Model spending from the cost log, by the owner's calendar day or month (the same day boundary the
 * daily budget lockdown uses), with the daily or monthly budget the owner set. Read only.
 */
export async function modelSpend(period: SpendPeriod, execute: typeof query = query): Promise<Spend | null> {
  try {
    const settings = await execute<{ key: string; value: string }>(
      "SELECT key, value FROM core_memory WHERE key IN ('timezone', 'budget_daily', 'budget_monthly')");
    const value = (key: string) => settings.rows.find(row => row.key === key)?.value;
    const zone = value("timezone") || process.env.SANDY_OWNER_TIMEZONE || "America/Los_Angeles";
    const unit = period === "today" ? "day" : "month";
    const total = await execute<{ cost: string }>(
      "SELECT COALESCE(SUM(cost_usd), 0) AS cost FROM cost_log WHERE created_at >= (date_trunc($2, NOW() AT TIME ZONE $1) AT TIME ZONE $1)",
      [zone, unit]);
    const budget = parseFloat(value(period === "today" ? "budget_daily" : "budget_monthly") ?? "");
    return { spent: Number(total.rows[0]?.cost ?? 0), budget: Number.isFinite(budget) && budget > 0 ? budget : null };
  } catch {
    // No cost log to read: the line says so instead of guessing.
    return null;
  }
}
