# Logging and error tracking

Every API log line is one JSON object on stdout, emitted by a single shared
pino root logger (`lib/observability/pino-logger.ts`). The legacy
`logEvent()` API (`lib/observability/logger.ts`) is unchanged for callers
and now writes through pino too, plus its usual `log_entries` row for the
Debug View.

## Line shape

```json
{
  "level": "info",
  "time": "2026-07-14T21:00:00.000Z",
  "service": "sandcastles-api",
  "component": "worker",
  "cid": "25c4ae8d-1026-43d7-ac14-88f6d4c8ad08",
  "taskId": "25c4ae8d-1026-43d7-ac14-88f6d4c8ad08",
  "jobId": "1234",
  "jobName": "execute-subtask",
  "msg": "Subtask started: reply-ok"
}
```

## Correlation ids (cid)

One filter traces a task end to end: `docker logs sandcastles-api | grep <taskId>`.

- The task UUID IS the correlation id. It is bound to AsyncLocalStorage at
  the moment the task is minted (POST /v1/tasks and runScheduledTask wrap
  processPlan in `runWithLogContext({ cid: taskId, taskId })`).
- `lib/queue.ts` stamps `cid` into every BullMQ job payload at the enqueue
  chokepoint (payload taskId first, ambient ALS cid second), and the worker
  wrapper rebinds the context on the consuming side, adding jobId/jobName
  and agentId for agent runs. Repeatable jobs with no task get a fresh
  per-run UUID.
- Plain HTTP requests get a per-request `requestId` from the middleware in
  index.ts.
- The pino `mixin` reads the ALS store on every emit, so modules never need
  to thread ids through their signatures.

## LLM call logging

Every completed chatCompletion emits one info line (component `router`,
`event: routing_outcome`) carrying: routed model, matched rule,
input_tokens, output_tokens, tool_calls, latency_ms, cost_usd, fallback
info, and the local/cloud category. Failed attempts write zero-cost error
rows to cost_log and a fallback warn line.

## Payload policy

Prompts, message bodies, and model output are NOT logged by default; only
counts, models, and costs are. Set `LOG_PROMPTS=true` (and recreate the api
container) to log full prompt/response payloads to stdout for debugging -
they never reach the log_entries table. The pino redact list additionally
censors credential-shaped keys (authorization, api_key, token, password,
pin, secret, cookie) at up to three levels of nesting.

`LOG_LEVEL` (default `info`) controls verbosity.

## Global error handling (deliberate policy)

- `unhandledRejection` / `uncaughtException`: pino fatal with stack +
  Sentry capture, then KEEP SERVING (personal always-on box; the failing
  request/job already failed on its own). See lib/process-guards.ts.
- BullMQ: worker `error`, job `failed`, and `stalled` events are logged
  centrally in lib/queue.ts with stacks and forwarded to Sentry.
- Express: a final 4-arg error handler in index.ts logs, captures, and
  answers JSON 500.

## GlitchTip (Sentry-compatible, optional)

Self-hosted error tracker, off by default. See
`docker-compose.glitchtip.yml` for bring-up. The api's SDK
(`lib/observability/sentry.ts`) initializes ONLY when `SENTRY_DSN` is set;
`captureException` is a safe no-op otherwise. Events carry the cid tag, so
a GlitchTip issue links back to the same trace filter.

## Out of scope (deliberately)

- `cli/` keeps plain console output: it is an interactive terminal program;
  stdout IS its UI.
- The dashboard is a browser app; its console usage never reaches server
  logs.
- Voice/terminal/browser-live WebSocket gateways and the Telegram bridge
  keep a handful of console lines pending their own pass; they are outside
  the task lifecycle / queue / LLM / API-route core this change covers.
