# Quality-of-Life Slash Commands

Three composer slash commands that improve daily workflow without expanding the
architectural surface. Sourced from the Hermes feature retrospective and
filtered against what SandCastles actually has wired today.

All three commands live in the dashboard composer (`services/dashboard/src/chat/ChatShell.tsx`).
There is no server-side slash command dispatcher; commands are intercepted in
`doSend()` before the message is sent to the assistant.

| Command | Status | Persists? | Surface |
|---------|--------|-----------|---------|
| `/btw <question>` | shipped | no | client + server |
| `/insights [days]` | shipped | no | client + server (`GET /v1/insights`) |
| `/branch [...]` | **deferred** | - | - |

---

## `/btw` - ephemeral side question

**What it does.** Answers a quick question using the current conversation as
context, without polluting the main thread.

**Usage.**

```
/btw <question>
```

**Where it runs.**

- Client: `ChatShell.tsx` `doSendBtw()`. The user message bubble and the assistant
  response are rendered inline with an `btw` chip and an amber accent. Both are
  in-memory only; reloading the conversation drops them.
- Server: `services/api/src/routes/chat.ts` `handleBtw()`, behind
  `mode: "btw"` in the `/v1/chat` request body.

**What is and is not done.**

- **Reads** the cached system prompt for the conversation (frozen-snapshot
  pattern, `lib/prompt/system-prompt-cache.ts`). If the conversation hasn't
  built a snapshot yet, falls back to the assistant's raw `system_prompt` -
  intentionally lighter than a full first-turn build, since the side question
  doesn't need core memory + skill catalog.
- **Reads** conversation history via the existing
  `getConversationWithSummary()` helper, with the same 30-message window the
  main route uses.
- **Calls** `chatCompletion()` with no tools wired. `/v1/chat` never wires
  tools into `chatCompletion` in any mode, so the "no tools" guarantee is
  structural, not flag-conditional.
- **Does NOT** write a `tasks` row.
- **Does NOT** persist the user message or the response to `messages`.
- **Does NOT** trigger fact extraction, pattern detection, or smart-title
  generation.
- **Does NOT** call `invalidateSessionPrompt`. Frozen-snapshot contract holds.
- **Does** still write to `cost_log` via the routing engine. Cost accounting
  is intentional - `/btw` calls show up in `/insights` summaries.

**Edge cases.**

- No `conversation_id` → returns "open a conversation first" inline. The
  composer hint surfaces this.
- Empty argument (`/btw` with no question) → renders a one-line help bubble
  inline; no API call.
- Model attempting a tool call → the route doesn't wire tools, so this can't
  happen by construction. If a future change wires tools in, the `mode: "btw"`
  branch should be revisited.

**Cost & observability.**

- Logged via `logEvent("info", "api", "btw_query", ...)` with conversation_id,
  query/response lengths, model, latency, cost. The full text is **not** logged.

---

## `/insights [days]` - activity & cost summary

**What it does.** Aggregates the last N days of cost and message activity
into a single inline report. Default 7 days.

**Usage.**

```
/insights        # last 7 days
/insights 30     # last 30 days
/insights 365    # last year (renders a wide-window note)
```

**Where it runs.**

- Client: `ChatShell.tsx` `doSendInsights()` calls `GET /v1/insights?days=N`,
  formats the response via `renderInsightsMarkdown()`, and appends it as an
  assistant-style message. The data layer (`generateInsights()` on the server)
  is reusable - a future dashboard analytics page can call the same endpoint.
- Server: `services/api/src/routes/insights.ts`, mounted at `GET /v1/insights`.

**Sections (current scope).**

1. **Cost summary** - total, breakdown by provider, breakdown by model (top 20).
   Free-tier providers (Gemini, LM Studio, Ollama) render at `$0.00` with a
   footnote rather than being hidden.
2. **Token usage** - total input, total output, output/input ratio.
3. **Top conversations by cost** - top 5, joined `messages` ↔ `cost_log` via
   `task_id`.
4. **Top conversations by activity** - top 5, by message count.
5. **Cost by day** - date-trunc histogram for the window.

All five queries run in parallel. Sub-1-second latency is the target; if total
latency exceeds 2 seconds the response includes a `Perf:` footer.

**Sections that are NOT yet wired.**

The original feature retrospective listed three more sections that depend on
infrastructure SandCastles doesn't have today:

- **Recall usage** - needs a structured event log emitting `recall_search`
  events.
- **Skill usage** - needs a `skill_load` event stream.
- **Memory activity / scanner blocks / errors & stalls** - same dependency.

The `deferred_sections` array on the response surfaces these by name. The
renderer prints a single line at the bottom of the report:
"_Sections wired once event logging is structured: recall_usage, skill_usage,
memory_activity, errors_and_stalls._" - explicit forward reference, not a TODO.

**Edge cases.**

- `/insights 0` or non-integer → server returns 400; client renders the error
  inline.
- `/insights 365` and beyond → response includes a wide-window note.
- Empty data → every section renders `(no data)` instead of being elided.

**Cost & observability.**

- Logged via `logEvent("info", "api", "insights_query", ...)` with days,
  latency, sections returned.

---

## `/branch` - DEFERRED

The original prompt called for `/branch [optional label]` with subcommands
`list`, `parent`, `delete` and a parent-chain history walker. **Not built.**

**Why deferred.** Building `/branch` properly requires three pieces of
infrastructure that aren't here yet:

1. **A server-side slash command dispatcher.** Today, slash commands are a
   client-side composer affordance in `ChatShell.tsx`. There is no central
   dispatcher in the API layer. `/branch` mutates server-side state (creates
   conversations, walks parent chains for prompt-building) - a client-only
   surface can't carry that load cleanly.
2. **A conversation-level branching primitive.** The `conversations` table has
   no `parent_conversation_id` / `branched_at_message_id` / `branch_label`
   columns. The schema migration is straightforward; the parent-chain walker
   in conversation-history retrieval is the harder part - every code path
   that builds prompt history (chat route, summarizer, recall) would need
   awareness.
3. **A Tier 1 approval bridge.** `/branch delete` is destructive. The trust
   system from Chapter 30 (`once / task / project / always` × `source / tool /
   action`) is task-lifecycle scoped today; routing a delete approval through
   it from a chat slash command is non-trivial.

**Building a single piece without the others ships a half-feature.** The
schema migration without the walker means inheritance silently doesn't work.
The walker without the dispatcher means the client has to construct branch
trees in a way that fights the existing message-loading flow. The dispatcher
alone with no use case is architectural overhead with no payoff.

**Future workstream.** When we revisit, the natural sequence is:

1. Decide whether to build a generic server-side slash command dispatcher
   (one-shot, but then `/btw` and `/insights` migrate to it for consistency)
   or a `/v1/conversations/:id/branch` endpoint that handles only branching.
   The endpoint approach is smaller; the dispatcher is more reusable.
2. Add the schema columns + parent-chain walker, with the walker behind a
   helper that all conversation-history readers call.
3. Wire the trust system bridge - likely a new `branch_delete` action scope.
4. Then ship the four subcommands (`create`, `list`, `parent`, `delete`)
   plus `recall_search`'s `include_parent_chain` flag.

The user-facing UX from the original prompt (subcommand surface, what
inherits, what doesn't, recursion semantics, re-parent on parent delete)
remains the spec when we get there.

`/branch merge` was already deferred in the original prompt; it stays
deferred.

---

## CI conventions

The `MUST NOT call invalidateSessionPrompt` guard count is checked by
`scripts/check-no-invalidate-count.sh` (FLOOR=10). `/btw` carries the guard
comment block (it reads the cached prompt and never mutates session state) but
does **not** raise the floor - the comment is documentation, the count is
about call sites that could plausibly invalidate but explicitly don't. Adding
a doc comment to a stateless handler doesn't change that surface.

If a future change makes `/btw` mutate session state, raise FLOOR to match
and re-confirm via `bash scripts/check-no-invalidate-count.sh`.
