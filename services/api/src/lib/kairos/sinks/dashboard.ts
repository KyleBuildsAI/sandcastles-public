/**
 * Dashboard sink - no-op beyond what publishAlert already did.
 *
 * The alerts table itself IS the dashboard feed. publishAlert has
 * already INSERTed (or UPDATEd on dedup) the row before fan-out, so
 * the dashboard's TanStack poll on /v1/kairos/alerts picks it up
 * automatically. This module exists as a sink target so the dispatch
 * router can switch on a uniform sink-string vocabulary instead of
 * conditionally short-circuiting on "dashboard" with special-case
 * logic.
 */
import type { AlertRow } from "../types.js";

export async function deliverToDashboard(_alert: AlertRow): Promise<void> {
  // Intentional no-op. The row already exists.
  return;
}
