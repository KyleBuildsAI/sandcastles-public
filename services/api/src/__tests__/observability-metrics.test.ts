/**
 * Library tests for services/api/src/lib/observability/metrics.ts.
 *
 * Not a route - there is no Express router. The single export `getMetrics`
 * issues eight sequential `query()` calls (tasks, cost, models, assistants,
 * tools, error-total, error-by-component, error-categories) against db.js and
 * assembles a pure aggregate. The only I/O dependency is `query` from
 * ../db.js, which we replace with an in-memory SQL-matching fake BEFORE a
 * cache-busting dynamic import (the `?t=` technique from
 * wallets-routes.test.ts / skills-lib.test.ts). The pure helper
 * `periodToInterval` is kept REAL and exercised through every period value
 * (including an invalid one that hits the `default` branch).
 *
 * We assert the assembled return shape across every numeric branch:
 *   - success_rate / avg_per_task with total > 0 AND total === 0
 *   - models error_rate with calls > 0 AND calls === 0
 *   - assistants success_rate with taskCount > 0 AND taskCount === 0
 *   - tools success_rate with execs > 0 AND execs === 0
 *   - null-coalescing for avg_latency / total_cost / cost / avg_duration
 *   - the by_component reducer loop and top_categories mapping
 * plus the exact $1 interval bind param threaded through every query.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Row shapes the fake returns (all-string, mirroring pg text output) ───────

interface TaskRow {
  total: string;
  completed: string;
  failed: string;
  avg_latency: string | null;
}
interface CostRow {
  total_cost: string | null;
  call_count: string;
}
interface ModelRow {
  model_name: string;
  calls: string;
  avg_latency: string | null;
  cost: string;
  error_count: string;
}
interface AssistantRow {
  slug: string;
  task_count: string;
  completed_count: string;
  cost: string;
}
interface ToolRow {
  tool_name: string;
  executions: string;
  success_count: string;
  avg_duration: string | null;
}
interface ComponentRow {
  component: string;
  count: string;
}
interface CategoryRow {
  category: string;
  count: string;
}

interface DbCall {
  sql: string;
  params: unknown[];
}

interface State {
  calls: DbCall[];
  task: TaskRow;
  cost: CostRow;
  models: ModelRow[];
  assistants: AssistantRow[];
  tools: ToolRow[];
  errorTotal: string;
  errorByComponent: ComponentRow[];
  errorCategories: CategoryRow[];
  throwNext: boolean;
}

const S: State = {
  calls: [],
  task: { total: "0", completed: "0", failed: "0", avg_latency: null },
  cost: { total_cost: null, call_count: "0" },
  models: [],
  assistants: [],
  tools: [],
  errorTotal: "0",
  errorByComponent: [],
  errorCategories: [],
  throwNext: false,
};

function reset(): void {
  S.calls = [];
  S.task = { total: "0", completed: "0", failed: "0", avg_latency: null };
  S.cost = { total_cost: null, call_count: "0" };
  S.models = [];
  S.assistants = [];
  S.tools = [];
  S.errorTotal = "0";
  S.errorByComponent = [];
  S.errorCategories = [];
  S.throwNext = false;
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────
// Discriminate on the FROM clause + distinguishing column expressions so each
// of the eight getMetrics queries routes to its own sink. Order matters: the
// error queries all read FROM log_entries, so match the most specific first.

mock.module("../lib/db.js", {
  defaultExport: { end: async (): Promise<void> => {} },
  namedExports: {
    pool: { end: async (): Promise<void> => {} },
    testConnection: async (): Promise<void> => {},
    query: async (
      sql: string,
      params: unknown[] = [],
    ): Promise<{ rows: unknown[] }> => {
      if (S.throwNext) {
        S.throwNext = false;
        throw new Error("boom db");
      }
      S.calls.push({ sql, params });
      const s = norm(sql);

      if (s.includes("FROM tasks") && s.includes("FILTER (WHERE status = 'completed')") && !s.includes("JOIN assistants")) {
        return { rows: [S.task] };
      }
      if (s.includes("FROM cost_log") && s.includes("call_count")) {
        return { rows: [S.cost] };
      }
      if (s.includes("FROM cost_log") && s.includes("GROUP BY model_name")) {
        return { rows: S.models };
      }
      if (s.includes("JOIN assistants")) {
        return { rows: S.assistants };
      }
      if (s.includes("FROM tool_executions")) {
        return { rows: S.tools };
      }
      if (s.includes("FROM log_entries") && s.includes("CASE")) {
        return { rows: S.errorCategories };
      }
      if (s.includes("FROM log_entries") && s.includes("GROUP BY component")) {
        return { rows: S.errorByComponent };
      }
      if (s.includes("FROM log_entries")) {
        return { rows: [{ total: S.errorTotal }] };
      }
      return { rows: [] };
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type MetricsModule = typeof import("../lib/observability/metrics.js");
async function load(): Promise<MetricsModule> {
  return import(`../lib/observability/metrics.js?t=${Date.now()}-${Math.random()}`) as Promise<MetricsModule>;
}

// ════════════════════════════════════════════════════════════════════════════
// getMetrics - fully populated, every "> 0" branch taken
// ════════════════════════════════════════════════════════════════════════════
test("getMetrics - populated dataset computes every rate + interval threading (week)", async () => {
  reset();
  S.task = { total: "10", completed: "8", failed: "2", avg_latency: "123.4" };
  S.cost = { total_cost: "5.55557", call_count: "10" };
  S.models = [
    { model_name: "claude-opus", calls: "4", avg_latency: "200.6", cost: "3.123456", error_count: "1" },
  ];
  S.assistants = [
    { slug: "sandy", task_count: "6", completed_count: "3", cost: "2.0" },
  ];
  S.tools = [
    { tool_name: "bash", executions: "5", success_count: "4", avg_duration: "42.9" },
  ];
  S.errorTotal = "7";
  S.errorByComponent = [
    { component: "router", count: "4" },
    { component: "worker", count: "3" },
  ];
  S.errorCategories = [
    { category: "timeout", count: "5" },
    { category: "other", count: "2" },
  ];

  const mod = await load();
  const m = await mod.getMetrics("week");

  // period echoed
  assert.equal(m.period, "week");

  // tasks
  assert.equal(m.tasks.total, 10);
  assert.equal(m.tasks.completed, 8);
  assert.equal(m.tasks.failed, 2);
  assert.equal(m.tasks.success_rate, 80); // 8/10 → 80.00
  assert.equal(m.tasks.avg_latency_ms, 123); // round(123.4)

  // cost (rounded to 4dp)
  assert.equal(m.cost.total_usd, 5.5556); // round(5.55557*1e4)/1e4
  assert.equal(m.cost.avg_per_task, 0.5556); // round(5.55557/10*1e4)/1e4

  // models
  assert.equal(m.models.length, 1);
  assert.equal(m.models[0].name, "claude-opus");
  assert.equal(m.models[0].calls, 4);
  assert.equal(m.models[0].avg_latency_ms, 201); // round(200.6)
  assert.equal(m.models[0].cost_usd, 3.1235); // round(3.123456*1e4)/1e4
  assert.equal(m.models[0].error_rate, 25); // 1/4 → 25.00

  // assistants
  assert.equal(m.assistants.length, 1);
  assert.equal(m.assistants[0].slug, "sandy");
  assert.equal(m.assistants[0].tasks, 6);
  assert.equal(m.assistants[0].success_rate, 50); // 3/6 → 50.00
  assert.equal(m.assistants[0].cost_usd, 2);

  // tools
  assert.equal(m.tools.length, 1);
  assert.equal(m.tools[0].name, "bash");
  assert.equal(m.tools[0].executions, 5);
  assert.equal(m.tools[0].success_rate, 80); // 4/5 → 80.00
  assert.equal(m.tools[0].avg_duration_ms, 43); // round(42.9)

  // errors
  assert.equal(m.errors.total, 7);
  assert.deepEqual(m.errors.by_component, { router: 4, worker: 3 });
  assert.deepEqual(m.errors.top_categories, [
    { category: "timeout", count: 5 },
    { category: "other", count: 2 },
  ]);

  // exactly eight queries issued, all bound with the "7 days" interval
  assert.equal(S.calls.length, 8);
  for (const c of S.calls) {
    assert.deepEqual(c.params, ["7 days"]);
  }
});

// ════════════════════════════════════════════════════════════════════════════
// getMetrics - empty dataset, every "=== 0" / null-coalesce branch taken (day)
// ════════════════════════════════════════════════════════════════════════════
test("getMetrics - empty dataset hits all zero/null fallbacks (day → '1 day')", async () => {
  reset();
  // All sinks left at their empty defaults: total 0, null costs/latency.

  const mod = await load();
  const m = await mod.getMetrics("day");

  assert.equal(m.period, "day");

  // tasks: total === 0 → success_rate 0; avg_latency null → parseFloat("0")=0
  assert.equal(m.tasks.total, 0);
  assert.equal(m.tasks.completed, 0);
  assert.equal(m.tasks.failed, 0);
  assert.equal(m.tasks.success_rate, 0);
  assert.equal(m.tasks.avg_latency_ms, 0);

  // cost: total_cost null → "0"; avg_per_task guarded by total===0 → 0
  assert.equal(m.cost.total_usd, 0);
  assert.equal(m.cost.avg_per_task, 0);

  // no models / assistants / tools rows
  assert.deepEqual(m.models, []);
  assert.deepEqual(m.assistants, []);
  assert.deepEqual(m.tools, []);

  // errors empty
  assert.equal(m.errors.total, 0);
  assert.deepEqual(m.errors.by_component, {});
  assert.deepEqual(m.errors.top_categories, []);

  // interval bind param is "1 day"
  assert.equal(S.calls.length, 8);
  for (const c of S.calls) {
    assert.deepEqual(c.params, ["1 day"]);
  }
});

// ════════════════════════════════════════════════════════════════════════════
// getMetrics - month interval + per-row zero-denominator branches
// ════════════════════════════════════════════════════════════════════════════
test("getMetrics - month interval; zero-call model / zero-task assistant / zero-exec tool", async () => {
  reset();
  // A model with 0 calls → error_rate guard hits the `: 0` branch; null cost/latency.
  S.models = [
    { model_name: "ghost-model", calls: "0", avg_latency: null, cost: "0", error_count: "0" },
  ];
  // An assistant with 0 tasks → success_rate `: 0` branch.
  S.assistants = [
    { slug: "idle", task_count: "0", completed_count: "0", cost: "0" },
  ];
  // A tool with 0 executions → success_rate `: 0` branch; null avg_duration.
  S.tools = [
    { tool_name: "noop", executions: "0", success_count: "0", avg_duration: null },
  ];

  const mod = await load();
  const m = await mod.getMetrics("month");

  assert.equal(m.period, "month");

  assert.equal(m.models[0].calls, 0);
  assert.equal(m.models[0].error_rate, 0);
  assert.equal(m.models[0].avg_latency_ms, 0); // null → 0
  assert.equal(m.models[0].cost_usd, 0);

  assert.equal(m.assistants[0].tasks, 0);
  assert.equal(m.assistants[0].success_rate, 0);

  assert.equal(m.tools[0].executions, 0);
  assert.equal(m.tools[0].success_rate, 0);
  assert.equal(m.tools[0].avg_duration_ms, 0); // null → 0

  // interval is "30 days"
  for (const c of S.calls) {
    assert.deepEqual(c.params, ["30 days"]);
  }
});

// ════════════════════════════════════════════════════════════════════════════
// getMetrics - invalid period casts through to the default interval branch
// ════════════════════════════════════════════════════════════════════════════
test("getMetrics - unknown period falls back to '1 day' (default switch arm)", async () => {
  reset();
  S.task = { total: "4", completed: "1", failed: "1", avg_latency: "10" };

  const mod = await load();
  // Force an out-of-union value to reach periodToInterval's `default` arm.
  const m = await mod.getMetrics("year" as unknown as "day");

  // period is echoed verbatim even though it's not a known value
  assert.equal(m.period, "year");
  // default interval → "1 day" threaded to every query
  for (const c of S.calls) {
    assert.deepEqual(c.params, ["1 day"]);
  }
  // success_rate still computes from the populated task row (1/4 → 25)
  assert.equal(m.tasks.success_rate, 25);
});

// ════════════════════════════════════════════════════════════════════════════
// getMetrics - a query rejection propagates (not swallowed)
// ════════════════════════════════════════════════════════════════════════════
test("getMetrics - underlying query rejection propagates", async () => {
  reset();
  S.throwNext = true;
  const mod = await load();
  await assert.rejects(() => mod.getMetrics("day"), /boom db/);
});

// ════════════════════════════════════════════════════════════════════════════
// getMetrics - by_component reducer aggregates multiple rows distinctly
// ════════════════════════════════════════════════════════════════════════════
test("getMetrics - by_component loop maps each component count independently", async () => {
  reset();
  S.errorTotal = "9";
  S.errorByComponent = [
    { component: "orchestrator", count: "5" },
    { component: "api", count: "3" },
    { component: "queue", count: "1" },
  ];
  S.errorCategories = [{ category: "rate_limit", count: "9" }];

  const mod = await load();
  const m = await mod.getMetrics("week");

  assert.equal(m.errors.total, 9);
  assert.deepEqual(m.errors.by_component, { orchestrator: 5, api: 3, queue: 1 });
  assert.deepEqual(m.errors.top_categories, [{ category: "rate_limit", count: 9 }]);
});
