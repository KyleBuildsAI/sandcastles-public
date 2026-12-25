# Testing

How to test SandCastles. The API service uses the Node built-in test runner
(`node:test` + `tsc`), the same tooling the existing 150+ suites in
`services/api/src/__tests__/` were written with. Vitest was considered and
rejected: it would create a second, parallel harness alongside an
established convention (the dashboard's vitest setup also mass-fails for
unrelated pre-existing reasons, so it is not a pattern to extend).

## Quick start

All commands run from `services/api/`:

| Command | What it runs | Needs |
|---|---|---|
| `npm test` | unit + integration suites | docker (for the test DB) |
| `npm run test:unit` | `foundation-*.test.ts` pure-logic suites | nothing external |
| `npm run test:integration` | `integration-*.test.ts` against a dedicated test DB | docker + the postgres container |
| `npm run test:watch` | unit suites, rerun on change | nothing external |
| `npm run smoke` | one real task through the live API | full compose stack UP |

## The three layers

### 1. Unit (`foundation-*.test.ts`)

Pure-logic coverage of the most load-bearing functions, DB and network
mocked with `mock.module`:

- `foundation-cost-tokens` - `calculateCost` (router), `estimateTextTokens`,
  `estimateMessageTokens`, and `injectHouseStyle` (the forced no-em-dash
  system rule)
- `foundation-plan-validation` - `parseJson`, `validatePlan`,
  `detectCycles`: the gate between LLM plan output and the subtask DAG
- `foundation-prompt-assembly` - `buildPlanningPrompt`: assistant roster,
  tool lists, approval categories, JSON contract
- `foundation-trust-enforcement` - `patternMatches`, `detectHardLimit`,
  `detectHardLimitsInText`, `hardLimitGate` (absolute vs grant-able Tier-3
  categories, deny-beats-allow)
- `foundation-task-state` - `checkTaskComplete`, `assembleResult` (sink
  detection, result joining, completion transition, follow-up jobs)
- `foundation-schedule-helpers` - `jobNameForSchedule` round trip,
  `validateCron`, `nextOccurrence`

Complementary to the existing suites (`trust-rules`, `wallet-math`,
`lifecycle-helper`, `local-first-routing`, ...), which stay untouched and
keep their per-suite `test:*` scripts.

### 2. Integration (`integration-task-lifecycle.test.ts`)

Drives the REAL production path with real Postgres:
`processPlan` (routes/tasks.ts) -> fake queue -> `subtaskProcessor`
(lib/worker.ts) -> `executor.ts` -> rows asserted in Postgres.

Scenarios: happy path to `completed` with assembled result and the
assistant message written back; tier-3 approval parking + PIN resume;
approval rejection; bounded re-plan exhaustion (3 model failures ->
`failed`); worker timeout guard.

Isolation guarantees:

- `scripts/test-integration.sh` recreates `sandcastles_test` as a
  SCHEMA-ONLY clone of the live DB every run (no live data is copied) and
  points `TEST_DATABASE_URL` at it. The suite refuses to run against any
  database whose name does not end in `_test`.
- `lib/llm.js` is module-mocked: no LLM call can escape, scripted planner
  and executor responses drive each scenario.
- `lib/queue.js` is module-mocked with an in-memory queue: nothing is ever
  enqueued to the live Redis, so the production worker can never pick up a
  test job.
- Embeddings, websocket broadcast, push, and memory-retrieval modules are
  stubbed; messages/approvals/assistants/subtasks/tasks tables are real.

### 3. Smoke (`smoke-task.e2e.ts`, `npm run smoke`)

The one test that touches live services. Submits
"reply with the single word OK" through `POST /v1/tasks`, polls
`GET /v1/tasks/:id`, asserts `completed` with a non-empty result and all
subtasks completed.

- Env: `API_URL` (default `http://localhost:3100`), `SANDCASTLES_TOKEN`
  (REQUIRED since auth-hardening: authentication is always on; mint one with
  `docker exec sandcastles-api node -e "import('./dist/lib/auth.js').then(m=>console.log(m.signToken()))"`,
  or use an API key via the X-API-Key header), `SMOKE_TIMEOUT_MS` (default 5 min).
- Cost: model choice is owned by the server's routing rules. The
  `orchestrator-planning` rule pins planning to the frontier tier, so a run
  costs roughly a cent, dominated by that single planning call; execution
  of the trivial subtask routes to the assigned assistant's tier. With the
  LM Studio workstation up, local-first rules make execution free. There is
  currently no way to force the planner onto a cheaper model per-request
  without changing routing rules; deliberately not done here.

## Conventions for new tests

- File name decides the layer: `foundation-*.test.ts` (unit),
  `integration-*.test.ts` (integration), `*-e2e.ts` (never picked up by
  `npm test`).
- Mock with `node:test`'s `mock.module` BEFORE `await import` of the module
  under test; a mocked module must export EVERYTHING any transitive
  importer uses (e.g. `lib/embeddings.js` needs `isEmbeddingEnabled`,
  `generateEmbedding`, `generateEmbeddingDetailed`, `searchSimilar`).
- Private functions are exposed through a `_testing` export (existing
  pattern from `lib/security/trust-rules.ts`; added to `lib/llm.ts` and
  `lib/orchestrator.ts`). No production logic was changed for testability
  beyond these export seams.

## Known limits (deliberately not refactored)

- `chatCompletion`'s retry/fallback loop (lib/llm.ts) talks to LiteLLM via
  bare `fetch` and shares module state with the router's 5-minute
  `model_registry` cache; unit-testing its fallback branches would need
  fetch interception plus cache-reset seams. The nano guards and fallback
  logging are exercised indirectly; full coverage would require injecting
  the HTTP layer (larger surgery than this foundation should do).
- `hardLimitGate`'s defensive default (unknown hard-limit category fails
  closed) is unreachable without patching the `HARD_LIMIT_PATTERNS` const;
  left untested rather than adding an injection seam to a security module.
- `getReadySubtasks` is one SQL query; its logic lives in Postgres and is
  covered by the integration suite, not unit tests.
- The dashboard's vitest harness mass-fails for pre-existing reasons
  (`React is not defined` across all specs). Frontend verification remains
  `npm run build` (tsc gate) + Playwright, per existing practice.

## Test databases and cleanup

`sandcastles_test` lives in the same postgres container as the live DB and
is dropped and recreated on every `npm run test:integration`. It costs a
few MB. To remove it manually:

```bash
docker exec sandcastles-postgres psql -U sandcastles -d postgres \
  -c 'DROP DATABASE IF EXISTS sandcastles_test WITH (FORCE)'
```
