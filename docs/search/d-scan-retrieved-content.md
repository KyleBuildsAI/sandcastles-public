# D-scan - read-time injection scan for retrieved content

Extends the P6-1 memory-write scanner to the read-time retrieval surfaces. Design source: [recall.md § Known gaps](./recall.md#known-gaps), specifically the `scanRetrievedContent` reference at recall.md:170.

## 1. Problem

The Prompt 5 scanner (P6-1, `scanRetrievedMemory`) runs on memory **writes** and on three read-time memory hydration paths (`core_memory`, `fact_search`, `conversation_summary`). It does NOT cover the two retrieval-tier surfaces that have shipped since: `recall_search` (Tier-0 tool, recall.md:170) and `searchMessageHistory` (`chat.ts:592`). A poisoned message stored in history surfaces through either surface unscanned and can inject the agent at read time. Closing this gap is gated on Phase 6 closure.

## 2. Decisions (locked)

1. **Symbol shape: extend + rename.** Rename `scanRetrievedMemory` → `scanRetrievedContent` in `services/api/src/lib/security/memory-scanner.ts`. Update three call sites: `services/api/src/lib/memory/fact-search.ts:19`, `services/api/src/lib/memory/core-memory.ts:276`, `services/api/src/lib/memory/summarizer.ts:79`. Update test references. The in-file TODO at memory-scanner.ts:337 anticipated this extension path.

2. **Coverage scope: `recall_search` and `searchMessageHistory` together.** Both have identical gap shape - SELECTed content flows into prompt injection with zero intervening scan. Single prompt covers both wraps.

3. **`ScanReadSource` enum extension:** add `"recall_search"` and `"message_search"` alongside existing `"core_memory" | "fact_search" | "conversation_summary"`.

4. **Policy: `surface: "memory" | "retrieval"` field added to `ScanReadContext`.** `memory` covers the three existing write-time-paired sources; `retrieval` covers the two new read-time-only sources. v1 applies the same rule set on both surfaces; the field exists so the engine can branch on it later without another signature change.

5. **Mode env var: unified `SCAN_MODE`.** No new per-surface env. `SCAN_MODE = log_only` (default) | `enforce`, applies to all five sources. `SCAN_DISABLE`, `SCAN_ALLOWLIST_IDS`, `SCAN_ALERT_ON_HIGH` unchanged.

6. **Rules for v1: same rule set as memory writes, just turned on.** TODO marker for per-surface severity-to-action tuning if the 48-hour observation window surfaces noise. Genuinely-different-rule-set work is not v1 scope.

## 3. Call-site shape

Mirrors the existing `scanRetrievedMemory` pattern at `fact-search.ts:19`:

```ts
const r = await scanRetrievedContent(hit.content, {
  source: "recall_search",
  surface: "retrieval",
  itemId: hit.id,
  conversationId: hit.conversation_id,
});
if (r.ok) safeHits.push(hit);
```

The `recall_search` wrap is straight-through - `recall_search` is a Tier-0 tool with its own error path. The `searchMessageHistory` wrap at `chat.ts:592` preserves the existing soft-fail-with-warn posture (dynamic import + try/catch + warn-log + render empty block); scanner failure must not break per-turn prompt assembly.

## 4. Test coverage

- Existing `scanRetrievedMemory` tests pass under the new name (rename-only behavior preserved)
- `recall_search` hits with injection content blocked in `enforce` mode
- `recall_search` hits with injection content pass through with log in `log_only` mode (v1 default)
- `searchMessageHistory` parity tests for both modes
- Allowlist bypass works on the retrieval surface (`SCAN_ALLOWLIST_IDS` honored)
- Frozen-snapshot regression: scanner state doesn't leak across sessions

## 5. Observation & rollout

Ship with `SCAN_MODE=log_only` by default. The 48-hour observation window covers both the P6-3b backfill (running concurrently) and this D-scan ship. Phase 6 closes when the window passes clean with no scanner-induced regressions. Flip `SCAN_MODE=enforce` after observation confirms retrieval surfaces don't produce excess noise.

## 6. Out of scope

- Per-surface env vars (`SCAN_MESSAGE_MODE`, `SCAN_RECALL_MODE`) - deferred until observation justifies divergence
- Different rule sets per surface - deferred; v1 reuses memory-write rules
- New scanner finding categories - the existing engine covers what retrieval needs
- Auto-quarantine / auto-delete of flagged stored content - read-time block only; write-side hardening is P6-1's job
- Dashboard surfacing of scanner verdicts - deferred to a follow-up prompt
