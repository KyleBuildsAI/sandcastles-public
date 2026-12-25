# KAIROS Detector Inventory

KAIROS is the SandCastles proactive monitoring layer. Detectors run on a
shared scheduler tick (every 60s) and emit alerts to severity-routed
sinks (dashboard, telegram). This file is the inventory + template for
all detectors. New detector? Add a section below following the same
shape, append to `services/api/src/lib/kairos/detectors/index.ts`'s
`DETECTORS` array, and you're wired in.

## Platform shape

| Surface | Path |
|---|---|
| Detector type | `services/api/src/lib/kairos/types.ts` (`Detector` interface) |
| Registry | `services/api/src/lib/kairos/detectors/index.ts` (`DETECTORS` array) |
| Scheduler | `services/api/src/lib/kairos/scheduler.ts` |
| Alert publish | `services/api/src/lib/kairos/publish.ts` (`publishAlert`, `resolveAlert`) |
| Sinks | `services/api/src/lib/kairos/sinks/{dashboard,telegram,index}.ts` |
| State | `kairos_detector_state` table (per-detector cadence + last outcome) |
| Alerts | `alerts` table; sink fan-out via `alert_routes` (severity → sinks[]) |
| Migrations | `scripts/migrate-097-kairos-platform.sql` (platform), `scripts/migrate-098-cost-log-error-capture.sql` (detector 3 prep), `scripts/migrate-099-kairos-detector-config.sql` (per-detector config table) |
| Per-detector config | `kairos_detector_config` table (PK on `(detector_id, key)`), read in each `evaluate()` via `loadDetectorConfig()` - see § Per-detector config below |

### Sink routing (severity → sinks)

| Severity | Sinks |
|---|---|
| `info` | dashboard |
| `warn` | dashboard |
| `critical` | dashboard + telegram |

Routing is **severity-based, not detector-based**. Every detector at the
same severity hits identical sinks. Adding a new sink (Discord, email,
sms) = one row update on `alert_routes`; no code change in detectors.

### Cadence

All detectors share the scheduler's 60s tick (`KAIROS_REPEATABLE_INTERVAL_MS`).
Each detector's `intervalSeconds` field gates whether its body runs on a
given tick - the cadence gate compares `last_evaluated_at` against
`intervalSeconds`. Cold-start grace skips the first tick after boot
(state row missing → seed + return without firing the detector body).

Today all three detectors set `intervalSeconds: 60` and run on every
tick. Faster detectors (`intervalSeconds: 30`) would run every other
scheduler pass; slower ones (`intervalSeconds: 300`) once every 5
ticks. The scheduler is per-tick, the detector is per-cadence.

### Dedup + cooldown

Every alert has a `dedupe_key`. Within `dedupeWindowSeconds` (default
3600s, i.e., 60 minutes) a repeat publish bumps `occurrence_count` and
the sinks DON'T re-fire - that's the cooldown. Outside the window the
old row is marked `resolved_at`, a fresh row is inserted, and sinks
fire again. This is the platform-level cooldown; detectors don't need
their own in-memory map.

For detectors with a clean recovery signal (e.g., "the failing workflow
just succeeded"), call `ctx.resolveAlert(dedupeKey)` to mark the active
alert resolved immediately rather than waiting for the dedup window
to expire.

### Warm-up window expectation

A freshly deployed KAIROS instance won't fire alerts until the data it
reads accumulates. Specifically:

- **Detector 1** (`scheduled-workflow-missed-window`): fires when
  `schedules` rows exist with cron schedules whose expected fire times
  have passed without a matching `workflow_runs` row. Requires at least
  one schedule + cron expression older than its tolerance.
- **Detector 2** (`workflow-failure-streak`): fires when 3+ consecutive
  `workflow_runs` rows for one workflow have `status='failed'`.
  Requires sustained workflow failures.
- **Detector 3** (`litellm-error-spike`): fires when a model exceeds
  20% error rate over 60 min with at least 5 calls in the window.
  Requires accumulated `cost_log` rows including some with
  `status='error'` (the column was added in migration 098 - pre-098
  data is uniformly `success`).

At deploy time (2026-05-10), `cost_log` carried ~14 rows/day, well
below detector 3's `min_calls=5/window`. Detector 3 will not fire under
natural traffic at this volume; it's installed and watching, but the
defaults are oriented to a future steady-state. See the
volume-tuning TODO anchor below.

## Detectors

### Detector 1 - scheduled-workflow-missed-window

**File:** `services/api/src/lib/kairos/detectors/scheduledWorkflowMissedWindow.ts`
**Severity (default):** `warn`
**Interval:** 60s
**Trigger:** A scheduled workflow's cron-expected fire time has passed
by more than `TOLERANCE_SECONDS` (120s) without a matching
`workflow_runs` row in the window.

Cheap path: cached `schedules.last_run_at` → if recent, skip the
`workflow_runs` scan. Authoritative path: scan `workflow_runs` for
rows in the expected window - handles the runner-crashed-mid-INSERT
case where `last_run_at` lies but `workflow_runs` is honest.

**dedupe_key:** `scheduled-workflow-missed-window:{schedule_id}`
**Recovery:** No explicit `resolveAlert` - alert ages out via dedup
window once the workflow starts running on schedule again.

**Configurable knobs:** `TOLERANCE_SECONDS` (120) and `JITTER_SECONDS`
(60) are still in-source constants. Future migration target; not yet
exposed via UI.

### Detector 2 - workflow-failure-streak

**File:** `services/api/src/lib/kairos/detectors/workflowFailureStreak.ts`
**Severity (default):** `warn` (escalates to `critical` at streak ≥ 5)
**Interval:** 60s
**Trigger:** `threshold_n` (3) consecutive `workflow_runs` rows for the
same workflow with `status='failed'`, evaluated over a `lookback_hours`
(24) window.

Single CTE query (`ROW_NUMBER` + `array_agg`) fetches each workflow's
last 5 runs in one round-trip - avoids N+1. Cheap path: most-recent
run is `succeeded` → call `ctx.resolveAlert` so the dashboard reflects
recovery immediately.

**dedupe_key:** `workflow-failure-streak:{workflow_id}`
**Recovery:** Explicit `resolveAlert` on next-run-succeeded.

**Configurable knobs (via `kairos_detector_config`):**

| Key | Default | Type | Validation |
|---|---|---|---|
| `threshold_n` | 3 | integer | ≥ 1 |
| `lookback_hours` | 24 | integer | 1-168 (max 1 week) |
| `critical_severity_at` | 5 | integer | ≥ 1 |

### Detector 3 - litellm-error-spike

**File:** `services/api/src/lib/kairos/detectors/litellmErrorSpike.ts`
**Severity (default):** `warn` (escalates to `critical` at error rate ≥ 50%)
**Interval:** 60s
**Trigger:** A model's error rate exceeds `error_rate_threshold` (20%)
over the last `window_minutes` (60), given at least `min_calls` (5)
calls in the window.

Reads `cost_log` post-PR #55 (status, error_class, error_message
columns from migration 098). Per-model grouping -`error_class` is
uniformly `'Error'` in current code, so per-(model + error_class)
adds zero discrimination today. Sample errors carry the top 3 distinct
`error_message` strings (truncated 200 chars each) so the alert body
shows what actually broke without a Loki / log-stream lookup.

**dedupe_key:** `litellm-error-spike:{model_name}`
**Recovery:** No explicit `resolveAlert` - error rates are
continuous-valued; rate drop simply stops next-pass publishing, alert
ages out via dedup window. Adding explicit recovery would race the
dedup TTL - defer until a real recovery semantic surfaces.

**Configurable knobs (via `kairos_detector_config`):**

| Key | Default | Type | Validation |
|---|---|---|---|
| `window_minutes` | 60 | integer | 1-1440 (max 24h) |
| `min_calls` | 5 | integer | ≥ 1 |
| `error_rate_threshold` | 20 | integer | 1-100 (percentage) |

The 50% critical-severity cutoff is still inline (not a knob this
round). Same config row will host both warn + critical bounds when
that becomes a knob.

## Per-detector config

Phase 1+2 (PR #57) migrated 6 hardcoded constants for Detectors 2 + 3
to the `kairos_detector_config` table and put a per-card edit UI at
`/kairos-config` in the dashboard.

### Storage

| Column | Type | Notes |
|---|---|---|
| `detector_id` | TEXT | PK part 1; matches `detector.id` |
| `key` | TEXT | PK part 2; matches the snake_case knob name |
| `value` | JSONB | Stored as JSON; coerced back to `number / string / boolean` at read time |
| `data_type` | TEXT | `'integer' / 'float' / 'string' / 'boolean'` (CHECK-constrained) |
| `description` | TEXT | Optional human-readable hint |
| `updated_at` | TIMESTAMPTZ | Updated on every UPSERT |

Each detector exports a `DEFAULT_CONFIG` const with the same shape as
its row set; that const is the fallback when a row is absent (after a
DELETE/reset, or before the migration seed runs). Verification scripts
import `DEFAULT_CONFIG` to assert seed-row equality against the live
constants - no eyeballing.

### Read path

```ts
const config = await loadDetectorConfig(detector.id, DEFAULT_CONFIG);
const { threshold_n, lookback_hours, critical_severity_at } = config;
```

`loadDetectorConfig<T>(detectorId, defaults)` runs a single SELECT
against `kairos_detector_config` per evaluate(). Microseconds per
lookup at 6 rows + indexed PK; no cache. **Hot reload:** edit a row,
the next 60s tick uses the new value - no API restart required.

### Write path (PUT/DELETE → `kairos.ts`)

| Endpoint | Effect |
|---|---|
| `GET /v1/kairos/config` | Lists detectors that have rows + their knobs. Detectors with **no** rows are not returned (UI shows no empty cards). |
| `PUT /v1/kairos/config/:detector_id/:key` | UPSERTs `value` after `validateDetectorConfig` passes; `await logEvent("info","kairos-config", …)` before 200 so the audit row is durable. |
| `DELETE /v1/kairos/config/:detector_id/:key` | Removes the row → next tick falls back to `DEFAULT_CONFIG`. Logs `action: "reset"` with the prior value. |

Audit log entries land in `log_entries` with `component='kairos-config'`
and metadata `{ detector_id, key, old, new, action, actor }`.

### Validation

`validateDetectorConfig(detectorId, key, value)` is the **single PUT-side
gate**. The rule book lives in a comment block above the function in
`services/api/src/lib/kairos/config.ts`. Add a knob → add a `case` →
done.

**Strict typeof rule (Phase 2 fix):** validators use strict
`typeof value === "number"` checks; numeric coercion of booleans /
strings is rejected. JS's `Number(true) === 1` and `Number("1") === 1`
otherwise let bad data sneak past integer rules and get stored as
JSONB `true` / `"1"`, which then crashes the SQL `bigint` cast at
detector evaluate time. Future validators added to the `switch` should
inherit this rule.

### UI

`services/dashboard/src/pages/KairosConfig.tsx` mirrors `WalletGuard.tsx`:
TanStack Query for fetch, `useMutation` per Save / Reset, inline error
display via mutation `onError`. **Per-card layout, per-knob save** -
no global save button. Reset prompts confirmation, then DELETEs the
row.

## TODO(brain) anchors

Detector code uses textually-distinct anchor strings so each target
prompt's `rg` query scopes cleanly. **8 anchors as of PR #56 → 2 after
PR #57.** The 6 `config-table` anchors closed out when their constants
moved to `kairos_detector_config`; the remaining two are independent
work items that did not get bundled into the config UI scope.

| Anchor text | Count | Status | Target prompt | Locations |
|---|---|---|---|---|
| `// TODO(brain): move to kairos_detector_config table` | **0** | **Closed** by PR #57 (Phase 1) | - | All 6 anchors removed when constants moved to the config table |
| `// TODO(brain): tune volume thresholds` | **1** | Open | Future volume-tuning prompt (after 2 weeks of accumulated traffic) | `litellmErrorSpike.ts` module-level docblock |
| `// TODO(brain): revisit grouping when error_class enrichment lands` | **1** | Open | Future error-class enrichment prompt | `litellmErrorSpike.ts` at the SQL block where `GROUP BY model_name` happens |

**Verify count after this stack:**
```bash
rg -c "TODO\(brain\): move to kairos_detector_config table" services/api/src
rg -c "TODO\(brain\): tune volume thresholds" services/api/src
rg -c "TODO\(brain\): revisit grouping when error_class enrichment lands" services/api/src
```

Expected: 0 / 1 / 1.

## Adding a new detector - template

```ts
// services/api/src/lib/kairos/detectors/yourDetectorName.ts
import { query } from "../../db.js";
import { loadDetectorConfig } from "../config.js";
import type { Detector } from "../types.js";

// Loaded from kairos_detector_config; fallback to const if row absent.
// Reset-to-default = DELETE row; loadDetectorConfig handles fallback.
// Verification scripts also import DEFAULT_CONFIG to assert seed-row
// equality against the live constants.
export const DEFAULT_CONFIG = {
  some_threshold: 42,
} as const;

export const detector: Detector = {
  id: "your-detector-id",            // kebab-case, used in dedupe keys
  name: "Human-readable detector name",
  defaultSeverity: "warn",
  intervalSeconds: 60,                // shared scheduler cadence

  async evaluate(ctx) {
    const config = await loadDetectorConfig(detector.id, DEFAULT_CONFIG);
    const { some_threshold } = config;

    const rows = await query(`SELECT ... FROM ... WHERE ...`);
    // Re-throw on query failure: scheduler's outer try/catch records
    // last_outcome='error' on the detector state row.

    for (const r of rows.rows) {
      await ctx.publishAlert({
        detectorId: detector.id,
        dedupeKey: `${detector.id}:${r.some_grouping_key}`,
        severity: r.someCondition >= criticalCutoff ? "critical" : "warn",
        title: `...`,
        body: `...`,
        context: { /* structured payload for dashboard */ },
        dedupeWindowSeconds: 3600,
      });
    }
  },
};
```

Then:

1. Append to `DETECTORS` in `detectors/index.ts` (no registration ceremony).
2. **Seed the knobs.** Add a migration that INSERTs one row per knob into
   `kairos_detector_config` matching the `DEFAULT_CONFIG` values exactly,
   plus an entry to `validateDetectorConfig` for each knob (strict
   `typeof` checks - see § Per-detector config above).
3. The UI will pick up the new detector automatically (any detector with
   rows in the table renders a card).

**Verification template** (file-based mjs, try/finally cleanup):
mirror `scripts/kairos/synthetic-spike-test.mjs` - bypass cadence,
inject synthetic data prefixed with a unique test marker, run
`evaluateOnceForTest()`, assert alert payload, clean up everything in
finally. Synthetic data prefix convention: `kairos-{detector-id}-test-${TS}`.
