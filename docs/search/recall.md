# Recall - hybrid lexical + semantic search over conversation history

Hermes Chapter 26.5, Prompt 7 of 7. The `recall_search` tool combines built-
in PostgreSQL `tsvector` full-text search with the existing pgvector
cosine-distance semantic search via Reciprocal Rank Fusion, and pipes the
top hits through a tiered summarizer (Gemini 2.5 Flash primary on Google's
free tier; Claude Haiku 4.5 fallback).

## How the lanes complement each other

- **Lexical** finds exact phrases, filenames, proper nouns, and specific
  numbers. Stemming handles plurals (`patios → patio`) and basic
  morphology; stopwords are dropped.
- **Semantic** finds conceptually similar content even when wording
  differs ("outdoor flagstone area" matches "patio").

A query like *"hidden hills patio budget"* benefits from both: lexical
nails the literal place name; semantic catches a conversation that
referred to it as "the outdoor project."

## Path A: per-task embeddings projected to per-message hits

SandCastles' `messages` table does NOT have its own embedding column. The
existing `tasks` table does - every chat round-trip writes one task row
whose embedding spans the user message + the assistant response.
`recall_search` runs the lexical lane over `messages.content_tsv` (added
in Migration 040) and the semantic lane over `tasks.embedding`, projecting
each task's rank to every message in the task via `messages.task_id`. The
hit shape is per-message regardless of which lane scored it.

A future hardening prompt may add per-message embeddings for true per-
message semantic granularity. That requires a new embedding pipeline (insert
hook + privacy-aware routing + backfill), explicitly out of scope here.

Messages without `task_id` (rare - system events, e.g. /help responses)
are reachable from the lexical lane only. Their `semantic_rank` is null
and the RRF formula `1/(60 + null)` gracefully contributes 0 from that
side, so they still rank correctly when their lexical relevance is high.

## Reciprocal Rank Fusion

Per-side candidate pool: 50 hits each, ordered by their native score
(`ts_rank_cd` for lexical, `1 - cosine_distance` for semantic). Final
fused score uses `k = 60`:

```
fused_score(doc) =  COALESCE(1/(60 + lexical_rank), 0)
                  + COALESCE(1/(60 + semantic_rank), 0)
```

The `FULL OUTER JOIN ... USING (id)` over message id naturally
accommodates one-sided hits.

## Privacy

Two distinct controls. **Both honored together.**

### Per-row tier filter (always on for cloud sessions)

Every message carries `privacy_tier` (`'cloud'` default, `'local'` when
written under `privacy === "required"`, per Prompt 4b). Cloud-bound
recall queries filter `WHERE privacy_tier <> 'local'`. A `local`-tier
message can never leak into a cloud-summarized response. **Verified
live** in the smoke test: a seeded `PRIVACY_LEAK_CANARY` row at
`privacy_tier='local'` returns 0 hits to a default query and 1 hit to a
`privacy: "required"` query.

### Private Mode skip (`privacy === "required"`)

When the calling session is in Private Mode, three things happen:
1. The privacy-tier filter is BYPASSED (private sessions see everything,
   including local-tier rows they themselves wrote).
2. The semantic lane is **skipped entirely** - the local embedding model
   (`local-nomic-embed`) produces 768-dim vectors that don't match the
   `tasks.embedding` 1536-dim column. Adding a cross-dimension mapping is
   a separate workstream. The tool returns `search_method: "lexical_only"`.
3. The summarizer is **not called**. The response carries
   `summarizer.tier === "skipped"` and
   `summarizer.fallback_reason === "private_mode_no_summarization"`. Zero
   cloud calls under any condition.

`privacy === "preferred"` does NOT trigger the skip. Preferred means
"prefer local but cloud is allowed", so summarization through Gemini is
still appropriate. Only `"required"` triggers the skip path.

## Tiered summarizer

| Tier | Model | Cost | When |
|---|---|---|---|
| Primary | `gemini-2.5-flash` | $0.00 (Google free tier) | Default |
| Fallback | `claude-haiku-4-5` | ~$0.0008/call | On Gemini failure or sticky daily-cap |
| Skipped | none | $0 | Empty hits OR Private Mode OR no_hits |

Both tier 1 and tier 2 calls go through the existing LiteLLM gateway so
cost telemetry, fallback chain wiring, and future model swaps are
config-only changes.

### Fallback triggers and reasons

- `gemini_rate_limited` - 429 with per-minute language. Subsequent calls
  attempt Gemini again (not sticky).
- `gemini_daily_cap` - 429 with `per_day` / `daily` / `requests_per_day`
  language. Sets the in-process sticky flag; every subsequent call routes
  directly to Haiku until the local Pacific date changes.
- `gemini_timeout` - 10-second primary timeout exceeded.
- `gemini_provider_error` - any other Gemini failure.
- `gemini_disabled_by_config` - `RECALL_GEMINI_ENABLED=false`. Direct to
  Haiku, no Gemini attempt.
- `private_mode_no_summarization` - Private Mode hard-blocks both tiers.
- `no_hits` - hits array is empty. Neither tier called.
- `all_summarizers_failed` - Gemini AND Haiku both failed. Tool returns
  `summary: null` and the agent works from raw hits.

### Sticky daily-cap reset

`geminiQuotaState` carries `lastResetPtDate` as a `MM/DD/YYYY` string
formatted in `America/Los_Angeles`. Every call computes today's PT date
and resets the flag if the date has changed. API restart resets the
state - at worst we waste one fallback call per restart.

## Free-tier Gemini disclosure

Google's Gemini Developer API free tier permits prompts and outputs to be
used for model improvement. SandCastles' default routing sends the
synthesized recall summarization prompt (the user's query plus the top
hits) through Gemini Flash on this tier.

If this is unacceptable for a particular deployment, set
`RECALL_GEMINI_ENABLED=false` and all summarization routes to Haiku
(~$0.0008/call). Private Mode sessions are unaffected - they never call
either tier regardless of the flag.

The dashboard surfaces this as a recall settings note when it ships
(deferred to a follow-up prompt).

## Configuration

All env vars; SandCastles has no central non-secret YAML config.

- `RECALL_GEMINI_ENABLED` - `"false"` to disable Gemini and route every
  summarization to Haiku. Default: `"true"`.
- `RECALL_PRIMARY_TIMEOUT_MS` - Gemini 10s default.
- `RECALL_FALLBACK_TIMEOUT_MS` - Haiku 15s default.
- `RECALL_MAX_INPUT_TOKENS` - 8000 default. Hits are truncated to fit;
  truncation is reflected in `summarizer.input_truncated`.
- `RECALL_MAX_OUTPUT_TOKENS` - 320 default (≈ 200 words).
- `GOOGLE_API_KEY` (NOT `GEMINI_API_KEY`) - the project's existing env
  var name. LiteLLM reads it; the SandCastles config at
  `config/litellm/config.yaml` points `gemini-2.5-flash` at the same
  variable.

## Tool surface

`recall_search(query, [project_id], [conversation_id], [from_date],
[to_date], [limit], [summarize])` - Tier 0, read-only, all assistants
permitted (Migration 041). Default `limit=8`, max `20`. Default
`summarize=true`.

Response shape mirrors the spec: `{ success, query, search_method, hits[],
summary?, summarizer? }`. Per-hit fields: `id`, `conversation_id`, `role`,
`content`, `created_at`, `privacy_tier`, `rrf_score`, `lexical_rank`,
`semantic_rank`, `rank`. `lexical_rank` and `semantic_rank` are
independently nullable.

## Known gaps

- **No per-message-injection scan on retrieved content.** The Prompt 5
  scanner runs on memory writes only. A poisoned message stored in
  history could surface through `recall_search` and inject the agent at
  read time. A future hardening prompt will add `scanRetrievedContent`
  with rules tuned for the retrieval surface.
- **No `summarizer_granularity` field exposed.** The fact that semantic
  ranking is computed at task-granularity is an implementation detail per
  Path A. The tool response doesn't surface it.
- **OpenAI embedding model has its own quota.** Recall's semantic lane
  uses `text-embedding-3-small`. If the OpenAI key hits its quota, the
  query embedding falls back to a zero vector (semantic lane returns
  whatever rank-1 task happens to be closest to the zero vector), and
  the tool still works via the lexical lane. Acceptable degradation.
- **Dashboard "Recall settings" + free-tier disclosure badge** deferred
  to a follow-up prompt.
