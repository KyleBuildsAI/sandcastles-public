// IMPORTANT: hydrate non-secret config from config/sandcastles.yaml BEFORE
// any other module reads process.env. Env vars always win on conflict;
// YAML provides defaults that survive when env is silent.
// Config FIRST: importing this module hydrates YAML defaults into process.env
// and validates the whole environment. A missing/malformed required var exits
// the process here (before anything tries to use undefined config).
import { config, configLoadResult, validateConfigOrExit } from "./lib/config/env.js";
import { rootLogger, childLogger } from "./lib/observability/pino-logger.js";
import { runWithLogContext } from "./lib/observability/log-context.js";
import { initSentry, captureException } from "./lib/observability/sentry.js";
import { randomUUID } from "node:crypto";
// Re-assert config at the top of the boot sequence so the fatal message is
// unmistakable in the log even though the import above already validated.
validateConfigOrExit();
const _configResult = configLoadResult;
const bootLog = childLogger({ component: "boot" });
rootLogger.info({
  component: "config",
  loaded: _configResult.loaded,
  source_path: _configResult.source_path,
  hydrated_keys: _configResult.hydrated_keys,
  skipped_keys: _configResult.skipped_keys,
  errors_count: _configResult.errors.length,
}, "config_loaded");
if (_configResult.errors.length > 0) {
  for (const e of _configResult.errors) rootLogger.warn({ component: "config" }, e);
}

import voiceDeveloperRoutes from "./routes/voice-developer.js";
import express from "express";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import healthRoutes from "./routes/health.js";
import certRoutes from "./routes/cert.js";
import chatRoutes from "./routes/chat.js";
import assistantRoutes from "./routes/assistants.js";
import taskRoutes from "./routes/tasks.js";
import approvalRoutes from "./routes/approvals.js";
import toolRoutes from "./routes/tools.js";
import skillRoutes from "./routes/skills.js";
import memoryRoutes from "./routes/memory.js";
import statusRoutes from "./routes/status.js";
import conversationRoutes from "./routes/conversations.js";
import curatorRoutes from "./routes/curator.js";
import authRoutes from "./routes/auth.js";
import { authMiddleware, csrfMiddleware, checkAuthState, loadSessionEpoch, loadAuthRequired } from "./lib/auth.js";
import { syncSkills } from "./lib/skills.js";
import { startTelegramBot } from "./lib/telegram.js";
import { startKairos } from "./lib/kairos/scheduler.js";
import kairosRoutes from "./routes/kairos.js";
import { startDiscordBot } from "./lib/discord.js";
import pushRoutes from "./routes/push.js";
import modelRoutes from "./routes/models.js";
import modelBadgeRoutes from "./routes/model-badges.js";
import mediaModelRoutes from "./routes/media-models.js";
import costRoutes from "./routes/cost.js";
import insightsRoutes from "./routes/insights.js";
import routingRuleRoutes from "./routes/routing-rules.js";
import integrationRoutes from "./routes/integrations.js";
import factRoutes from "./routes/facts.js";
import headhunterRoutes from "./routes/headhunter.js";
import deepResearchRoutes from "./routes/deep-research.js";
import deepThoughtRoutes from "./routes/deep-thought.js";
import { resumeUnfinishedSessions as resumeDeepThought } from "./lib/deep-thought/engine.js";
import evolutionRoutes from "./routes/evolution.js";
import codeRoutes from "./routes/code.js";
import heartbeatRoutes from "./routes/heartbeat.js";
import sandMdRoutes from "./routes/sand-md.js";
import channelRoutes from "./routes/channels.js";
import browserRoutes from "./routes/browser.js";
import preferenceRoutes from "./routes/preferences.js";
import sandbarRoutes from "./routes/sandbar.js";
import feedbackReportRoutes from "./routes/feedback-report.js";
import projectRoutes from "./routes/projects.js";
import appHubRoutes from "./routes/apps.js";
import logRoutes from "./routes/logs.js";
import metricsRoutes from "./routes/metrics.js";
import reportRoutes from "./routes/reports.js";
import failureAnalysisRoutes from "./routes/failure-analyses.js";
import deadLetterRoutes from "./routes/dead-letter.js";
import apiKeyRoutes from "./routes/api-keys.js";
import autoskillRoutes from "./routes/autoskill.js";
import experimentRoutes from "./routes/experiments.js";
import harnessRoutes from "./routes/harness.js";
import adminRoutes from "./routes/admin.js";
import scheduleRoutes from "./routes/schedules.js";
import metaHarnessRoutes from "./routes/meta-harness.js";
import walletRoutes from "./routes/wallets.js";
import autofillRoutes from "./routes/autofill.js";
import interviewRoutes from "./routes/interview.js";
import workRoutes from "./routes/work.js";
import reflectRoutes from "./routes/reflect.js";
import artifactRoutes from "./routes/artifacts.js";
import mcpRoutes from "./routes/mcp.js";
import feedbackRoutes from "./routes/feedback.js";
import agentRoutes from "./routes/agents.js";
import workflowRoutes from "./routes/workflows.js";
import sandRoutes from "./routes/sand.js";
import webhookRoutes from "./routes/webhooks.js";
import multiAgentRoutes from "./routes/multi-agents.js";
import synthesizerRoutes from "./routes/synthesizer.js";
import profileRoutes from "./routes/profile.js";
import accountRoutes from "./routes/account.js";
import drawingRoutes from "./routes/drawings.js";
import compareRoutes from "./routes/compare.js";
import workstationRoutes from "./routes/workstation.js";
import lifecycleRoutes from "./routes/lifecycle.js";
import trustRoutes from "./routes/trust.js";
import voiceRoutes from "./routes/voice.js";
import voicePipelineRoutes from "./routes/voice-pipeline.js";
import voiceTurnRoutes from "./routes/voice-turns.js";
import voiceJobRoutes from "./routes/voice-jobs.js";
import { startVoiceJobWorker } from "./lib/voice/jobs.js";
import fileRoutes from "./routes/files.js";
import imageRoutes from "./routes/images.js";
import libraryRoutes from "./routes/library.js";
import widgetRoutes from "./routes/widgets.js";
import widgetCandidateRoutes from "./routes/widget-candidates.js";
import appearanceRoutes from "./routes/appearance.js";
import { initWebSocket } from "./lib/websocket.js";
// Piece Live-Narrate: server-side narration broker that listens for
// task / subtask events and emits {type:"narrate"} frames Sandy
// speaks via Web Speech as a side channel.
import { initNarrationBroker } from "./lib/voice/narrate.js";
import { mountVoiceLiveWs } from "./routes/voice-live.js";
import { mountOpenAILiveWs } from "./routes/voice-openai-live.js";
import { mountGrokLiveWs } from "./routes/voice-grok-live.js";
import { mountTerminalWs } from "./routes/terminal.js";
import { mountBrowserLiveWs, startBrowserReaper } from "./routes/browser-live.js";
import { logVoiceKeyPresence } from "./lib/voice/runtime-keys.js";
import { setVoiceBackend } from "./lib/voice-lifecycle.js";
import { GeminiLiveServerBackend } from "./lib/voice/gemini-live-backend.js";
import pool from "./lib/db.js";
import redis from "./lib/redis.js";
import { createWorker } from "./lib/queue.js";
import { subtaskProcessor } from "./lib/worker.js";
import { recoverStuckTasks } from "./lib/recovery.js";
import { installProcessGuards } from "./lib/process-guards.js";


// Global safety net so one missed .catch on a background job cannot crash
// the whole API (Node 22 exits on unhandled rejection by default).
installProcessGuards();
// Sentry-compatible error tracking (GlitchTip). No-op unless SENTRY_DSN set.
initSentry().catch(() => { /* init logs its own failure */ });

const app = express();
const PORT = config.PORT;

// Single trusted proxy hop (Caddy). Without this, behind the reverse proxy
// req.ip is Caddy's container IP for EVERY client, collapsing all rate limits
// and the login lockout onto one shared key. Trusting exactly 1 hop makes
// req.ip the real client (Caddy appends it to X-Forwarded-For), and avoids the
// permissive "trust all proxies" footgun.
app.set("trust proxy", 1);

app.use(express.json({ limit: "12mb" }));
app.use(cookieParser());

// H2: Rate limiting (300/min global, 30/min LLM, 10/min admin)
const globalLimiter = rateLimit({ windowMs: 60_000, max: 300, standardHeaders: true, legacyHeaders: false });
const llmLimiter = rateLimit({ windowMs: 60_000, max: 30, message: { error: "Too many LLM requests" } });
// Cheap authenticated reads that the dashboard polls on a timer. Bounded well
// above the poll rate so normal use never trips it, while still capping abuse.
const pollLimiter = rateLimit({
  windowMs: 60_000,
  max: parseInt(process.env.RATE_LIMIT_POLL_PER_MIN ?? "400", 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests" },
});
const adminLimiter = rateLimit({ windowMs: 60_000, max: 10, message: { error: "Too many admin requests" } });
// Stricter limiter for credential / account-takeover endpoints, keyed on the
// real client IP (via trust proxy). Layered on top of the per-account login
// lockout in lib/auth.ts so a remote PIN/2FA brute-force is throttled hard.
const authLimiter = rateLimit({ windowMs: 60_000, max: 20, standardHeaders: true, legacyHeaders: false, message: { error: "Too many authentication attempts. Try again shortly." } });
app.use(globalLimiter);
app.use(["/v1/auth/login", "/v1/auth/rotate-pin", "/v1/config/pin", "/v1/auth/google/start", "/v1/account/2fa"], authLimiter);

// Widget-page state API: the /v1/widgets/c/<slug>/state endpoints are called by
// fetch() from inside null-origin sandboxed widget pages (Origin: null), authed
// by the X-Widget-Token header, NOT cookies. They need wildcard, NON-credentialed
// CORS and that custom header - incompatible with the credentialed dashboard CORS
// below (which reflects only configured origins, not `null`, and would swallow
// the OPTIONS preflight). This must run first, and only for the /state subpath.
app.use((req, res, next) => {
  if (req.path.startsWith("/v1/widgets/c/") && req.path.endsWith("/state")) {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Headers", "Content-Type, X-Widget-Token");
    res.header("Access-Control-Allow-Methods", "GET, PUT, OPTIONS");
    res.header("Access-Control-Max-Age", "600");
    if (req.method === "OPTIONS") { res.sendStatus(204); return; }
  }
  next();
});

// C3: CORS restricted to configured origins
const CORS_ORIGINS = new Set((process.env.CORS_ORIGIN ?? "https://localhost:8443,https://localhost").split(",").map((s) => s.trim()));
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && CORS_ORIGINS.has(origin)) res.header("Access-Control-Allow-Origin", origin);
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.header("Access-Control-Allow-Credentials", "true");
  if (req.method === "OPTIONS") { res.sendStatus(204); return; }
  next();
});

// Request logging + per-request correlation context. Handlers (and
// everything they call) inherit requestId via AsyncLocalStorage; task
// submission narrows the context to cid = task id when the task is minted.
const httpLog = childLogger({ component: "http" });
app.use((req, res, next) => {
  const start = Date.now();
  const requestId = randomUUID();
  res.on("finish", () => {
    // requestId is attached explicitly: the finish event fires from the
    // socket's async context, where the request's ALS store may be gone.
    httpLog.info({ method: req.method, path: req.path, status: res.statusCode, latency_ms: Date.now() - start, requestId }, "http_request");
  });
  runWithLogContext({ requestId }, () => next());
});

// Routes - public first, then auth middleware, then protected
app.use(healthRoutes);
app.use(authRoutes);
app.use(certRoutes);
app.use("/avatars", express.static("/workspace/avatars", { maxAge: "1h", fallthrough: false }));
app.use(webhookRoutes);
// Dedicated bearer-only auth inside this router; dashboard credentials do not apply.
app.use("/api/voice/developer", (req, res, next) =>
  (req.method === "GET" || req.method === "HEAD" ? pollLimiter : adminLimiter)(req, res, next), voiceDeveloperRoutes);
app.use("/api/voice", llmLimiter, voiceTurnRoutes);
app.use("/api/jobs", voiceJobRoutes);
// Default-DENY: everything below requires a session cookie, Bearer token, or
// X-API-Key. The explicit public allowlist lives in lib/auth.ts.
app.use(authMiddleware);
// CSRF (origin/host check) for cookie-authenticated state changes.
app.use(csrfMiddleware);
app.use("/v1/chat", llmLimiter);
app.use("/v1/tasks", llmLimiter);
app.use("/v1/appearance", llmLimiter);
app.use("/v1/admin", adminLimiter);
app.use(chatRoutes);
app.use(assistantRoutes);
app.use(taskRoutes);
app.use(approvalRoutes);
app.use(toolRoutes);
app.use(skillRoutes);
app.use(memoryRoutes);
app.use(statusRoutes);
app.use(conversationRoutes);
app.use(curatorRoutes);
app.use(pushRoutes);
app.use(modelRoutes);
app.use(modelBadgeRoutes);
app.use(mediaModelRoutes);
app.use(costRoutes);
app.use(insightsRoutes);
app.use(routingRuleRoutes);
app.use(integrationRoutes);
app.use(factRoutes);
app.use(projectRoutes);
app.use(appHubRoutes);
app.use(logRoutes);
app.use(metricsRoutes);
app.use(reportRoutes);
app.use(metaHarnessRoutes);
app.use(walletRoutes);
app.use(autofillRoutes);
app.use(interviewRoutes);
app.use(workRoutes);
app.use(reflectRoutes);
app.use(artifactRoutes);
app.use(failureAnalysisRoutes);
app.use(deadLetterRoutes);
app.use(apiKeyRoutes);
app.use(autoskillRoutes);
app.use(experimentRoutes);
app.use(harnessRoutes);
app.use(adminRoutes);
app.use(scheduleRoutes);
app.use(mcpRoutes);
app.use(feedbackRoutes);
app.use(agentRoutes);
app.use(workflowRoutes);
app.use(widgetCandidateRoutes);
app.use(widgetRoutes);
app.use(headhunterRoutes);
app.use(deepResearchRoutes);
app.use(deepThoughtRoutes);
app.use(evolutionRoutes);
app.use(codeRoutes);
app.use(heartbeatRoutes);
app.use(sandMdRoutes);
app.use(channelRoutes);
app.use(browserRoutes);
app.use(preferenceRoutes);
app.use(sandbarRoutes);
app.use(feedbackReportRoutes);
app.use(multiAgentRoutes);
app.use(synthesizerRoutes);
app.use(profileRoutes);
app.use(accountRoutes);
app.use(drawingRoutes);
app.use(compareRoutes);
app.use(workstationRoutes);
app.use(lifecycleRoutes);
app.use(trustRoutes);
app.use(voiceRoutes);
app.use(voicePipelineRoutes);
app.use(fileRoutes);
app.use(imageRoutes);
app.use(libraryRoutes);
app.use(appearanceRoutes);
app.use(kairosRoutes);
app.use(sandRoutes);

// Central express error handler - after every route so anything they throw
// or next(err) lands here: structured fatal-path log + error tracker, JSON 500.
app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  rootLogger.error({ component: "http", err, method: req.method, path: req.path }, "unhandled route error");
  captureException(err, { method: req.method, path: req.path });
  if (!res.headersSent) res.status(500).json({ error: "Internal server error" });
});

// H8: Worker processor extracted to lib/worker.ts. Failure/error/stalled
// logging is centralized in lib/queue.ts (attachWorkerObservability).
const worker = createWorker(subtaskProcessor);
const voiceWorker = startVoiceJobWorker().catch((err) => {
  rootLogger.error({ component: "voice-orchestrator", err }, "CLI worker startup failed");
  return null;
});
worker.on("ready", () => {
  bootLog.info("BullMQ worker connected and ready");
});

// Start server
const server = app.listen(PORT, () => {
  bootLog.info({ port: PORT }, "SandCastles API server started");

  // Sandy voice gateway FIRST so its manual server.on('upgrade') handler
  // attaches before the /ws WebSocketServer registers its own auto-listener
  // that would otherwise abort non-/ws upgrades with HTTP 400 (ws library
  // path-filter behavior). Order matters; do not reorder these two lines.
  mountVoiceLiveWs(server);
  mountOpenAILiveWs(server);
  mountGrokLiveWs(server);
  // Terminal gateway uses the same noServer + manual-upgrade technique and
  // must also attach before the path-bound /ws server below.
  mountTerminalWs(server);
  // Browser live view uses the same noServer + manual-upgrade technique and
  // must also attach before the path-bound /ws server below.
  mountBrowserLiveWs(server);
  startBrowserReaper();
  initWebSocket(server);
  // Live narration broker - subscribes to the broadcastEvent stream
  // and emits {type:"narrate"} frames for meaningful task milestones.
  // Idempotent + env-gated; no-op on SANDY_NARRATION_ENABLED=0.
  initNarrationBroker();
  // One-shot startup log of which voice keys are visible to the api
  // process. Values are NEVER logged - only booleans. Operators use
  // this to confirm env passthrough is working without needing to
  // `printenv` inside the container.
  logVoiceKeyPresence();
  // Server-initiated voice hooks (orchestrator speakPlanSummary etc.).
  if ((process.env.SANDY_VOICE_ENABLED ?? "0") === "1") {
    setVoiceBackend(new GeminiLiveServerBackend());
  }
  checkAuthState().then((ok) => { if (!ok) process.exit(1); });
  // Deep Thought sessions run for hours; pick up any that a deploy or
  // crash interrupted so the paid deliberation is not lost.
  resumeDeepThought();
  // Load the session-revocation epoch so verifyToken can enforce it synchronously.
  loadSessionEpoch().catch(() => {});
  loadAuthRequired().catch(() => {});

  syncSkills().then(() => {
    bootLog.info("Skills synced");
  }).catch((err) => {
    bootLog.error({ err }, "Skill sync failed");
  });

  // Channel toggles (Channels page): a bridge switched off there stays down.
  import("./lib/channels.js").then(async ({ isChannelEnabled }) => {
    if (await isChannelEnabled("telegram")) {
      startTelegramBot().catch((err) => {
        bootLog.error({ err }, "Telegram bot startup error");
      });
    } else {
      bootLog.info("Telegram bot disabled via Channels");
    }
    if (await isChannelEnabled("discord")) {
      startDiscordBot().catch((err) => {
        bootLog.error({ err }, "Discord bot startup error");
      });
    } else {
      bootLog.info("Discord bot disabled via Channels");
    }
  }).catch(() => { /* fall back to unconditional start below never happens; bridges soft-skip on missing tokens */ });

  // KAIROS proactive monitoring scheduler - runs every 60s on the
  // dedicated `sandcastles-kairos` queue. Detector body is gated by
  // a per-detector cold-start grace + cadence check.
  startKairos().catch((err) => {
    bootLog.error({ err }, "KAIROS startup error");
  });

  import("./lib/observability/reporter.js").then(({ scheduleWeeklyReport, scheduleDailyPrune }) => {
    scheduleWeeklyReport().catch(() => { /* fire-and-forget */ });
    scheduleDailyPrune().catch(() => { /* fire-and-forget */ });
  }).catch(() => { /* fire-and-forget */ });

  import("./lib/meta-harness/schedule.js").then(({ syncMetaHarnessSchedule }) => {
    syncMetaHarnessSchedule().catch(() => { /* fire-and-forget */ });
  }).catch(() => { /* fire-and-forget */ });

  import("./lib/reflect/digest.js").then(({ scheduleReflectDigest }) => {
    scheduleReflectDigest().catch(() => { /* fire-and-forget */ });
  }).catch(() => { /* fire-and-forget */ });

  import("./lib/heartbeat/index.js").then(({ syncHeartbeatSchedule }) => {
    syncHeartbeatSchedule().catch(() => { /* fire-and-forget */ });
  }).catch(() => { /* fire-and-forget */ });

  import("./lib/prompt/sand-md.js").then(({ ensureSandMd }) => {
    ensureSandMd().catch(() => { /* fire-and-forget */ });
  }).catch(() => { /* fire-and-forget */ });

  import("./lib/curator.js").then(({ syncCuratorSchedule }) => {
    syncCuratorSchedule().catch(() => { /* fire-and-forget */ });
  }).catch(() => { /* fire-and-forget */ });

  import("./routes/sandbar.js").then(({ sweepStuckSandbarDesigns }) => {
    sweepStuckSandbarDesigns().catch(() => { /* fire-and-forget */ });
  }).catch(() => { /* fire-and-forget */ });

  import("./lib/backup.js").then(({ scheduleDailyBackup }) => {
    scheduleDailyBackup().catch(() => { /* fire-and-forget */ });
  }).catch(() => { /* fire-and-forget */ });

  import("./lib/schedules.js").then(({ syncAllSchedules }) => {
    syncAllSchedules().catch(() => { /* fire-and-forget */ });
  }).catch(() => { /* fire-and-forget */ });

  // v1.5.0 - biweekly OpenRouter catalog refresher. First run lands
  // ~5 minutes after startup so the dashboard surfaces "last
  // refreshed at …" quickly on a fresh deploy; subsequent runs are
  // 14 days apart (re-armed by the worker handler).
  import("./lib/openrouter-refresh.js").then(({ scheduleOpenRouterRefresh }) => {
    scheduleOpenRouterRefresh(5 * 60 * 1000).catch(() => { /* fire-and-forget */ });
  }).catch(() => { /* fire-and-forget */ });

  import("./lib/system-metrics.js").then(({ primeCpuSampler }) => {
    primeCpuSampler();
  }).catch(() => { /* fire-and-forget */ });

  // Headhunter: arm the recurring job-scrape run if the user enabled a schedule.
  import("./lib/headhunter/schedule.js").then(({ syncHeadhunterSchedule }) => {
    syncHeadhunterSchedule().catch(() => { /* fire-and-forget */ });
  }).catch(() => { /* fire-and-forget */ });

  // ChatJimmy nano health canary -- repeatable demo probe + Telegram alert on
  // down/recovery. Re-registered idempotently here so it survives reboot.
  import("./lib/chatjimmy-canary.js").then(({ scheduleChatjimmyCanary }) => {
    scheduleChatjimmyCanary().catch(() => { /* fire-and-forget */ });
  }).catch(() => { /* fire-and-forget */ });

  recoverStuckTasks().catch((err) => {
    bootLog.error({ err }, "Recovery failed");
  });

  // Hard Rule 6: a routing rule pointing at a non-existent model must
  // fail loudly at startup, not 30 seconds into the first chat. This
  // throws on the first dangling reference and exits the process.
  import("./lib/router.js").then(({ validateRoutingRulesAtStartup }) => {
    return validateRoutingRulesAtStartup();
  }).catch((err) => {
    rootLogger.fatal({ component: "router", err }, "Routing rules failed validation - refusing to start");
    captureException(err, { stage: "startup-routing-validation" });
    process.exit(1);
  });

  // v1.5.x - reconcile model_registry against LiteLLM's actual
  // /v1/models list. Marks ghost rows (enabled in registry but
  // missing from the gateway) as health_status='failed' so the
  // pre-run validateModelForExecution guard rejects them. Without
  // this sweep, never-health-checked rows (~16 OpenRouter aliases
  // at last count) slipped through and produced LiteLLM 400 "Invalid
  // model name" failures mid-run. Soft-fail: empty LiteLLM response
  // logs warn and skips, doesn't mass-disable the registry.
  import("./lib/model-config-sync.js").then(({ syncRegistryWithLiteLLMConfig }) => {
    return syncRegistryWithLiteLLMConfig();
  }).then((result) => {
    rootLogger.info({ component: "model-sync", ...result },
      `Registry sync complete: ${result.marked_failed} ghosts marked failed (${result.litellm_models_seen} LiteLLM models, ${result.registry_rows_checked} enabled registry rows)`);
  }).catch((err) => {
    rootLogger.warn({ component: "model-sync", err }, "Registry sync failed");
  });

  // Initialize WorkstationManager (singleton). Soft-fail: if the config is
  // missing or workstation is unreachable, log and continue - cloud paths
  // are unaffected.
  Promise.all([
    import("./lib/workstation-manager.js"),
    import("./lib/websocket.js"),
  ]).then(([{ getWorkstationManager }, { broadcastEvent }]) => {
    const wm = getWorkstationManager();
    wm.on("availability-change", (payload: { from: string; to: string; at: string }) => {
      broadcastEvent({
        type: "workstation_availability",
        task_id: "system",
        data: payload,
        timestamp: new Date().toISOString(),
      });
    });
    return wm.initialize().then(() => {
      rootLogger.info({ component: "workstation" }, `WorkstationManager initialized (availability=${wm.getAvailability()})`);
    });
  }).catch((err) => {
    rootLogger.warn({ component: "workstation", err }, "WorkstationManager unavailable");
  });
});

// Graceful shutdown
function shutdown(signal: string): void {
  bootLog.info(`Received ${signal}, shutting down gracefully`);
  server.close(async () => {
    await (await voiceWorker)?.close();
    await worker.close();
    await pool.end();
    redis.disconnect();
    process.exit(0);
  });
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
