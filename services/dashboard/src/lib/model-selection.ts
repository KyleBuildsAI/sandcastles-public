/**
 * Shared model-selection filter.
 *
 * The rule: selectors show ALL selectable models, with favorites floated to
 * the top. Favoriting a model does NOT gate whether it can be picked - it
 * just pins it first here and surfaces it in other aspects of the platform.
 * Chat, Agent run dialog, Agent settings, Workflows, Draw, Schedules - every
 * selector calls this helper and gets the full list, favorites first.
 *
 * (Previously this filtered to favorited-only, which hid every non-favorited
 * model from every picker on every surface, including mobile. That made newly
 * added and latest models invisible until favorited - the bug this fixes.)
 *
 * Pure, no React, no side effects. Drop into any selector that
 * already has a list of models with a `favorited?` boolean.
 *
 * v1.5 health-aware: when `excludeUnhealthy: true`, models whose last
 * "hi" connection test failed are dropped from the result. Backed by
 * model_registry.health_status (migration 065). Never opt-in by
 * default - execution surfaces (Chat / Agents / Wizard / Workflows)
 * pass it explicitly so the Models page still shows broken rows for
 * diagnostics.
 */

export interface SelectableModelLike {
  name: string;
  enabled?: boolean;
  favorited?: boolean;
  health_status?: string | null;
}

export interface SelectableOpts {
  /** Deprecated / no-op. All models are selectable now (favorites just
   *  sort first), so this flag no longer changes the result. Kept so
   *  existing call sites that pass it still type-check. */
  includeAllModels?: boolean;
  /** When true, also drop disabled models from the result. Selector
   *  surfaces (Chat, Agents) usually want this; the Models page leaves
   *  it false so disabled rows still appear in the discovery list. */
  excludeDisabled?: boolean;
  /** When true, drop models whose last health check returned 'failed'.
   *  Untested models stay visible - only definitely-broken models are
   *  filtered. Execution surfaces pass true; Models page leaves it
   *  false so the operator can still see and retest broken models. */
  excludeUnhealthy?: boolean;
}

/**
 * Return the models selectable at a call site: every model (optionally
 * minus disabled / failed), sorted so favorites come first. Favoriting a
 * model changes its order and prominence, never whether it can be picked.
 */
export function getSelectableModels<T extends SelectableModelLike>(
  models: readonly T[],
  opts: SelectableOpts = {},
): T[] {
  let out = [...models];
  if (opts.excludeDisabled) {
    out = out.filter((m) => m.enabled !== false);
  }
  if (opts.excludeUnhealthy) {
    // Only drop the explicit "failed" bucket. Untested ('unknown' /
    // null) and 'working' both pass - we don't want to hide every
    // model on a fresh install just because nothing's been tested yet.
    out = out.filter((m) => m.health_status !== "failed");
  }
  // Favorites float to the top. Array.prototype.sort is stable, so within
  // favorites and within the rest the caller's incoming order (the backend
  // returns favorited-first, then tier, then name) is preserved.
  return out.sort((a, b) => Number(Boolean(b.favorited)) - Number(Boolean(a.favorited)));
}

/** True iff the named model exists in the list AND is favorited.
 *  Used by Chat/Agents to detect "user just unfavorited the model
 *  this surface had selected" so the UI can warn and force a re-pick. */
export function isFavorited<T extends SelectableModelLike>(
  models: readonly T[],
  name: string | null | undefined,
): boolean {
  if (!name) return false;
  const m = models.find((x) => x.name === name);
  return m?.favorited === true;
}

/** True iff the named model is failed-health. Lets execution surfaces
 *  warn the user when their last selection has since gone red. */
export function isUnhealthy<T extends SelectableModelLike>(
  models: readonly T[],
  name: string | null | undefined,
): boolean {
  if (!name) return false;
  const m = models.find((x) => x.name === name);
  return m?.health_status === "failed";
}
