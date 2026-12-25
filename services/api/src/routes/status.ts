import { Router } from "express";
import { query } from "../lib/db.js";
import { testConnection as testDb } from "../lib/db.js";
import { testConnection as testRedis } from "../lib/redis.js";
import { testConnection as testLlm } from "../lib/llm.js";
import { getApiVersion } from "../lib/version.js";
import { getSystemMetrics } from "../lib/system-metrics.js";
import { getDockerMemoryStats } from "../lib/docker-stats.js";

const router = Router();

// /v1/status/docker - per-container RAM usage (cached ~4s). Powers the Home
// page Docker memory panel.
router.get("/v1/status/docker", async (_req, res) => {
  try {
    res.json(await getDockerMemoryStats());
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// /v1/status/system - real-time CPU/memory/disk/uptime for the API container.
// Registered before the parameterized status route would be (none today, but
// still - literal-before-param is the safe pattern).
router.get("/v1/status/system", async (_req, res) => {
  try {
    const metrics = await getSystemMetrics();
    res.json(metrics);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Run a COUNT query and return the integer, or null if the query throws (e.g.
// a table/column that doesn't exist in this deployment). Never propagates -
// the overview endpoint must degrade gracefully, one missing count at a time,
// rather than 500-ing the whole Home dashboard.
async function safeCount(sql: string): Promise<number | null> {
  try {
    const r = await query<{ count: string }>(sql);
    const n = Number.parseInt(r.rows[0]?.count ?? "", 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

// /v1/status/overview - cheap, per-category live counts that power the Home
// "Explore" grid. Every count is individually guarded (see safeCount), so a
// schema drift on one table degrades that one number to null instead of
// breaking the page. Grouped to mirror the sidebar nav taxonomy.
router.get("/v1/status/overview", async (_req, res) => {
  try {
    const [
      tasksActive, projects, schedules, workflows, widgets,
      assistants, agents, skills, tools, memoryFacts,
      models, mcpServers,
      experiments, reports, wallets,
    ] = await Promise.all([
      safeCount("SELECT COUNT(*) as count FROM tasks WHERE status IN ('planning','executing','awaiting_input')"),
      safeCount("SELECT COUNT(*) as count FROM projects"),
      safeCount("SELECT COUNT(*) as count FROM schedules"),
      safeCount("SELECT COUNT(*) as count FROM workflows"),
      safeCount("SELECT COUNT(*) as count FROM widgets"),
      safeCount("SELECT COUNT(*) as count FROM assistants WHERE enabled = true"),
      safeCount("SELECT COUNT(*) as count FROM agents"),
      safeCount("SELECT COUNT(*) as count FROM skills WHERE enabled = true"),
      safeCount("SELECT COUNT(*) as count FROM tools WHERE enabled = true"),
      safeCount("SELECT COUNT(*) as count FROM facts"),
      safeCount("SELECT COUNT(*) as count FROM model_registry"),
      safeCount("SELECT COUNT(*) as count FROM mcp_servers"),
      safeCount("SELECT COUNT(*) as count FROM experiments"),
      safeCount("SELECT COUNT(*) as count FROM reports"),
      safeCount("SELECT COUNT(*) as count FROM api_wallets"),
    ]);

    res.json({
      work: { tasks_active: tasksActive, projects, schedules, workflows, widgets },
      ai: { assistants, agents, skills, tools, memory_facts: memoryFacts },
      models: { models, mcp_servers: mcpServers },
      insights: { experiments, reports, wallets },
      sampled_at: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/status", async (_req, res) => {
  try {
    const [dbHealth, redisHealth, llmHealth, taskStats, assistantCount, skillCount, toolCount] = await Promise.all([
      testDb().then(() => "ok" as const).catch(() => "error" as const),
      testRedis().then(() => "ok" as const).catch(() => "error" as const),
      testLlm().then(() => "ok" as const).catch(() => "error" as const),
      query<{
        active: string;
        completed_today: string;
        failed_today: string;
        total: string;
      }>(`SELECT
        COUNT(*) FILTER (WHERE status IN ('planning','executing','awaiting_input')) as active,
        COUNT(*) FILTER (WHERE status = 'completed' AND created_at > NOW() - interval '24 hours') as completed_today,
        COUNT(*) FILTER (WHERE status = 'failed' AND created_at > NOW() - interval '24 hours') as failed_today,
        COUNT(*) as total
      FROM tasks`),
      query<{ count: string }>("SELECT COUNT(*) as count FROM assistants WHERE enabled = true"),
      query<{ count: string }>("SELECT COUNT(*) as count FROM skills WHERE enabled = true"),
      query<{ count: string }>("SELECT COUNT(*) as count FROM tools WHERE enabled = true"),
    ]);

    const stats = taskStats.rows[0];

    res.json({
      version: getApiVersion(),
      health: {
        database: dbHealth,
        redis: redisHealth,
        llm: llmHealth,
      },
      tasks: {
        active: parseInt(stats.active, 10),
        completed_today: parseInt(stats.completed_today, 10),
        failed_today: parseInt(stats.failed_today, 10),
        total: parseInt(stats.total, 10),
      },
      assistants: parseInt(assistantCount.rows[0].count, 10),
      skills: parseInt(skillCount.rows[0].count, 10),
      tools: parseInt(toolCount.rows[0].count, 10),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

export default router;
