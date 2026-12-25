# Agent Anatomy Crosswalk

Maps the seven-element agent anatomy (LLM, Prompt, Orchestration, Tools & Skills,
Security & Governance, Memory, plus a Context -> Observe -> Reason -> Act core
loop) onto the SandCastles codebase, with exact `file:line` citations.

**Verified against running code: 2026-06-02.** Paths are relative to the repo
root (`/opt/sandcastles` at runtime). This doc is the unified crosswalk; the
per-subsystem detail lives in the numbered `docs/architecture/*` docs.

Verdict: **all seven elements are implemented in code.** Two shape notes and a
short drift list follow the element map.

---

## 1. LLM gateway

Requests are resolved to a model, then proxied through LiteLLM to the provider.

- `config/litellm/config.yaml:1-415` - model registry (60+ models, fallback
  chains, OpenRouter passthrough `:206-224`, `LITELLM_URL` / master key
  `:414-415`).
- `services/api/src/lib/router.ts:174-414` - `resolveModel()`: override pin ->
  harness recommendations (`:210-298`) -> routing-rule loop (`:301-374`) ->
  Private-Mode local-only (`:379-395`) -> assistant fallback (`:397-411`). Tier
  / condition match `:120-152`; `buildFallbackChain` `:155-172`. Startup
  fail-fast on dangling rule refs `:425-455`.
- `services/api/src/lib/llm.ts:188-275` - `chatCompletion()` resolution;
  `callLiteLLM()` `:61-146` POSTs `${LITELLM_URL}/v1/chat/completions`; retry +
  fallback loop `:390-682`; ChatJimmy-nano input guard + empty-200 reroute
  `:284-318,478-524`.
- `services/api/src/lib/model-validation.ts:29-79` (pre-exec guard) ·
  `model-health.ts:117-227` (per-model health) · `model-capabilities.ts:22-113`
  (sampling-param sanitizer) · `provider-refresh.ts:147-224` (catalog drift).

## 2. Prompt (per-assistant system-prompt assembly)

Assembled at session start (frozen snapshot) and augmented per turn.

- `services/api/src/routes/chat.ts:389-564` - frozen-snapshot build: base
  `system_prompt` + skill block + core memory (`:502`) + facts (`:503-504`) +
  skills catalog (`:525-535`) + connected stack (`:543-544`), frozen to cache
  (`:552-562`).
- `services/api/src/routes/chat.ts:566-625` - per-turn blocks (user-context
  `:568`, semantic message-history hits `:591-608`, attachments) injected as
  separate `system` messages; final array + `chatCompletion` call `:613-682`.
- `services/api/src/lib/prompt/system-prompt-cache.ts:54-147` (freeze/cache) ·
  `prompt/user-context.ts:30-50` (date/time + city-only location) ·
  `prompt/connected-stack.ts:26-66` (tools / MCP / agents) ·
  `lib/executor.ts:42-75` (subtask-path assembly) ·
  `lib/multi-agents/prompts.ts:21-66` (orchestrator / planner / builder) ·
  `lib/voice/persona.ts:51-78` + `services/api/config/sandy-persona.txt` (voice).

## 3. Orchestration (DAG plan + re-plan)

Two parallel systems: a multi-subtask DAG and a single-agent autonomous loop.

- DAG: `services/api/src/lib/orchestrator.ts:207-259` `generatePlan()` ->
  `ExecutionPlan` (subtasks, `depends_on`, approval tiers); cycle check
  `:123-205`; **re-plan** `replan()` `:261-319` (frontier tier).
- DAG exec: `lib/executor.ts:21-119` `executeSubtask`, `:121-139`
  `getReadySubtasks` (dependency gate), `:271-339` `handleSubtaskFailure`
  (re-plan on attempt 1, fail on >=2), `:160-269` `assembleResult`. Queue:
  `lib/worker.ts:164-259` (BullMQ `subtaskProcessor`).
- Single agent: `lib/agents/agent-runner.ts:494-688` `runAgent`, `:824-1693`
  main loop, `:1643-1689` re-plan on >=3 consecutive failures; `agent-planner.ts:81-138`
  `generateInitialPlan`, `:140-237` `generateNextAction`, `:239-287`
  `replanAfterFailure`.

## 4. Tools & Skills (+ function-calling loop and caps)

- Registry: `services/api/src/lib/tools/registry.ts:64-514` `TOOL_DEFINITIONS`
  (40+ tools); dispatch `:516-628`; permission-checked `executeTool` (incl.
  widget dispatch) `:1122-1188`.
- Skills: `lib/skills.ts:10` (`SKILLS_DIR=/app/skills`), `:244-318`
  `discoverAllSkills`, `:326-336` `syncSkills`; `skill_load` / `skill_resource`
  tools `registry.ts:260-287`.
- **Function-calling loop, two levels, two caps:**
  - Inner tool-round loop `lib/llm.ts:447-620`; cap **`MAX_TOOL_ROUNDS = 5`**
    (`llm.ts:44`; throws at `:622`).
  - Outer agent step loop `lib/agents/agent-runner.ts:824-1693`; cap
    **`run.max_iterations ?? agent.max_iterations ?? 50`** (default
    `routes/agents.ts:95`), enforced by `lib/agents/agent-guard.ts` `checkGuards`
    each step at `agent-runner.ts:829`.

## 5. Security & Governance

- Three-tier approval: `lib/approval.ts:32-44` `createApproval` (tier 3 =>
  `pin_required`), `:71-80` PIN-gated resolve.
- **Always-approve / hard-limit categories (6)** -
  `lib/security/hard-limits.ts:14-40`: **money, deletion, messaging,
  publishing, production, system_config** (money / deletion / production /
  system_config => tier 3; messaging / publishing => tier 2). Trust short-circuit
  `lib/security/trust-rules.ts:78-99`. Planner-prompt tiering
  `lib/orchestrator.ts:87-96`.
- Auth: `lib/auth.ts:57-92` JWT middleware (public-path exemptions, cookie +
  Bearer), `:10-51` HS256-pinned sign/verify, `:23-41` session-epoch revocation,
  `:94-149` login rate-limit. PIN bcrypt(12) `approval.ts:7-30`.
- Scanners: `lib/security/memory-scanner.ts` - write-time `scanMemoryContent()`
  `:1-140` (prompt-injection, credential-exfil, ssh-backdoor, invisible-unicode,
  destructive-cmd, data-exfil); read-time `scanRetrievedMemory()` `:309-432`
  (default `log_only`); skill-load `scanSkillBody()` `:434-585`; autoskill write
  `scanAutoSkillContent()` `:587-699`. Scoped trust (once/task/project/always)
  `lib/security/trust-rules.ts:1-439`; tool-arg preflight
  `lib/agents/tool-preflight.ts:57-152`.

## 6. Memory

- Core-memory assembly: `lib/memory/core-memory.ts:28` `getCoreMemory`,
  `formatCoreMemoryForPrompt` (2200-char cap); write pipeline `:112-194`.
- pgvector retrieval: facts `lib/memory/fact-search.ts:28-79` (`embedding
  <=> $1::vector` at `:55`); messages `lib/memory/message-search.ts:155-198`
  (dual 768 + 1536). HNSW indexes `scripts/migrate-014-indexes.sql`.
- Knowledge-graph traversal: `lib/memory/graph.ts:3-31,33-81` (recursive CTE
  over `fact_relationships`, max depth 5).
- Fact extraction: `lib/memory/fact-extractor.ts:33-123` (LLM SPO extraction,
  scan, supersession), insert + embed `:125-163`; embedding routing
  `lib/embeddings.ts:52-144`.

## 7. Core loop (Context -> Observe -> Reason -> Act)

- In code: `lib/llm.ts:447-620` - `for (round = 0; round <= MAX_TOOL_ROUNDS;
  round++)` -> `callLiteLLM` (observe) -> model output (reason) -> `onToolCall`
  exec (act) -> append tool result -> continue. Outer autonomous variant:
  `lib/agents/agent-runner.ts:824-1693` (THINK `generateNextAction` -> ACT
  tool/message -> observe via result).

### A. Context is built ONCE and held static across rounds

Memory + facts are assembled once, then the loop only **appends** prior results
(no re-grounding per round), in both loops:

- `lib/executor.ts:59-75` builds `systemPrompt` (core memory + facts +
  user-context) once and the `messages` array.
- `lib/llm.ts:416` `const conversationMessages = [...messages]` (single copy
  before the loop); loop appends only - assistant msg `:462`, tool result
  `:473`. No `getRelevantFacts` / `formatCoreMemory` call exists inside
  `llm.ts`, so memory/facts are never re-fetched per round.
- Outer loop `agent-runner.ts:824-1693`: each step calls
  `generateNextAction(sysWithDir, goal, plan, steps, ...)` `:913`, reusing the
  once-built system prompt and accumulating `steps[]`. No memory re-fetch inside
  `agent-runner.ts`.

### B. The agent loop IS phase-tagged; canonicalized onto CORA 2026-06-02

The agent loop already records each step with a typed `StepPhase`
(`think | act | observe | replan`, `lib/agents/types.ts:2`), persisted to
`agent_steps.phase` and returned by the trace API - so the loop was never fully
implicit. What was missing was a canonical mapping onto the four-stage model.

**RESOLVED:** `lib/agents/cora.ts` adds a `CoraStage`
(`context | observe | reason | act`) type and a `CORA_STAGE` mapping
(`observe->observe`, `think|replan->reason`, `act->act`; `context` is the
implicit top-of-loop input assembly, not a recorded phase). The agent-run trace
API (`routes/agents.ts`, `/v1/agent-runs/:runId` and `/:runId/steps`) now emits
`cora_stage` per step, and the dashboard `StepCard` renders it as a badge - so a
run replays as a CORA cycle.

The inner `llm.ts` tool-round loop is intentionally left untagged (hot path on
every model call; the CORA cycle is meaningful at the agent-step granularity).
Outcome-level events still use `logEvent` (`observability/logger.ts:11-46`,
`event: 'routing_outcome' | ...`), and other named state machines remain
(`SemanticLoopStage` `loop-detector.ts:258`, preflight `phase:` fields).

---

## Drift / limitations vs the anatomy (descriptive)

1. **No prior unified crosswalk doc** existed; the seven-element map was scattered
   across `docs/architecture/*`. (This doc closes that gap.)
2. ~~Core loop is implicit / unnamed~~ **RESOLVED 2026-06-02 (B):** the agent
   loop's typed `StepPhase` is now mapped onto a canonical `CoraStage`
   (`lib/agents/cora.ts`) and surfaced as `cora_stage` per step in the trace API +
   dashboard badge. The inner `llm.ts` tool-round loop is intentionally left
   untagged (hot path).
3. **Context is static within a loop** (A): memory/facts assembled once, not
   re-grounded per round/step; only prior results accumulate.
4. **Two parallel orchestration systems** (`ExecutionPlan` DAG vs `AgentPlan`)
   that do not cross-trigger; loop detection + constraint validation exist on the
   agent path only. **Partially addressed 2026-06-02:** the DAG re-plan was
   one-shot (attempt 1 only); it is now bounded-iterative up to
   `MAX_REPLAN_ATTEMPTS` (default 3, env `DAG_MAX_REPLAN_ATTEMPTS`) in
   `executor.ts:handleSubtaskFailure`. Unifying the two planners and porting loop
   detection to the DAG path remain open (higher risk).
5. **Two separate round caps** (`MAX_TOOL_ROUNDS = 5` inner vs `max_iterations =
   50` outer), not one unified bound.
6. ~~Read-path memory scanning defaults to `log_only`~~ **RESOLVED 2026-06-02:**
   read-path scanning now runs in `enforce` (`SCAN_MODE=enforce` in
   `docker-compose.yml`), so block-tier retrieved memory is excluded from the
   prompt, not just logged (`memory-scanner.ts:309-432`); a block raises a KAIROS
   alert (`SCAN_ALERT_ON_HIGH=true`). Enabled after a clean review of the live
   corpus (0 block-tier findings across 354 facts, 4 core-memory items, 875
   messages). Override to `log_only` via `.env` to revert without a redeploy.
7. ~~Provider catalog refresh is partial~~ **RESOLVED 2026-06-02:** DeepSeek,
   Anthropic, and LM Studio now have live model-list fetchers in
   `provider-refresh.ts` (DeepSeek + LM Studio use the OpenAI-compatible
   `/models`; Anthropic uses cursor-paginated `/v1/models`), and the api service
   receives their keys (`docker-compose.yml`). Anthropic validated live (10
   models); DeepSeek / LM Studio skip cleanly until a key / base URL is set. An
   offline LM Studio throws (recorded as an error) rather than flagging its
   models as drift.
8. **Memory freshness lag** - fact extraction + core-memory writes surface at the
   next session (frozen-snapshot), not the triggering turn.
