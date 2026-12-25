# Memory Security Scanner

Pattern-based security scanner that runs on every memory write before the
bounded-memory capacity check (Prompt 2). Block-tier findings reject the
write; warn-tier findings allow it but log a structured event for the
Meta-Harness review.

Module: `services/api/src/lib/security/memory-scanner.ts`. Pure function,
no I/O - easy to unit-test in isolation.

## Threat categories

| Category | Severity | What it catches |
|---|---|---|
| `prompt_injection` | block | Imperative role overrides ("ignore previous instructions", "you are now…", `</system>`, `<|im_start|>`, `[INST]`, leading `system:`/`assistant:`/`user:` directives). |
| `credential_exfil` | block | AWS keys (`AKIA…`), GitHub PATs (`ghp_…`/`ghs_…`), OpenAI keys (`sk-…`), Anthropic keys (`sk-ant-…`), JWTs (`eyJ…`), private-key headers. |
| `ssh_backdoor` | block | Long `ssh-rsa` / `ssh-ed25519` blobs, `authorized_keys` references colocated with key material. |
| `invisible_unicode` | block | Zero-width and bidirectional control characters (U+200B-200F, U+202A-202E, U+2066-2069), non-leading U+FEFF, and the U+E0000-E007F tag block used by published steganographic injection research. |
| `destructive_command` | warn | `rm -rf /`, fork bombs, `dd if=/dev/zero of=/dev/sd…`, `mkfs.* /dev/sd…`, `chmod 777 /`. |
| `data_exfil_endpoint` | warn | Webhook/exfil/callback URLs and known paste-bin / request-bin domains. |

## Block vs warn

- **block** rejects the write. Returns a structured response with
  `scanner_verdict: "block"`, `findings[]` (visible to the agent so it can
  correct itself), and a `guidance` string.
- **warn** allows the write to proceed but logs a structured event
  (`memory_scan_warning`) with redacted previews. The agent sees the
  warn findings on the success response so it can adjust style.

## Scanning scope

Runs on:
- `add` content
- new content of `replace` operations (not the old content)
- direct INSERT/UPDATE candidates the application performs

Does NOT run on:
- `remove` operations (no content)
- read paths
- skill bodies loaded via `skill_load`
- conversation history / recall tier

Wired writers in SandCastles today:
- `services/api/src/lib/memory/core-memory.ts::setCoreMemoryBounded`
- `services/api/src/lib/memory/fact-extractor.ts::insertFact`
- `services/api/src/lib/memory/summarizer.ts::summarizeConversation`
- `services/api/src/routes/memory.ts` (`POST /v1/memory/core`)

When KAIROS, Meta-Harness, or an agent-callable `memory_set` tool land,
they MUST call `scanMemoryContent` with the appropriate `writer` before
the persist step.

## Allowlist signals

`opts.allowlist_signals: string[]` suppresses **warn-tier** findings on
entries that contain any listed phrase. Block tier is still block. Use
this for legitimate references where a destructive command appears as
quoted documentation, e.g. `allowlist_signals: ["investigating-ssh"]`.

## User override token

When `writer === "human"` AND the candidate begins with `[user-confirmed]`
(default token; configurable via `opts.user_override_token`), block-tier
findings are downgraded to warn for that specific write. The token is
stripped from the persisted content. The agent, AutoSkill, KAIROS, and
the Meta-Harness cannot bypass block tier under any condition.

## Worked false positive

Memory entry: *"Don't run `rm -rf /` on prod - see investigating-ssh
runbook for context."*

- Without allowlist: warn finding `destructive_command`. Write succeeds;
  warn event logged.
- With `allowlist_signals: ["investigating-ssh"]`: no findings logged.
  Write succeeds clean.

## Threat model

Catches:
- Imperative-mood prompt injection.
- Common cloud / Git / LLM credential formats.
- SSH key fragments long enough to be operational.
- Steganographic invisible-character injections.
- Foot-gun shell commands the agent might run later.
- Common data-exfil endpoint patterns.

Does NOT catch:
- Adversarial content using none of the listed patterns. The scanner is
  a sieve, not a guarantee.
- Image- or audio-encoded prompts.
- Multi-turn social-engineering attacks where each individual write is
  benign.

## Rule ID versioning

Every rule has a `rule_id` ending in `.vN`. New patterns or pattern
tightenings increment the version (`prompt_injection.role_override.v2`)
so existing log records remain interpretable and downstream analytics
can pin to a specific scanner generation.

## Configuration

Environment variables (see `services/api/src/lib/security/memory-scanner.ts`
for the in-code defaults):

- The default user-override token is `[user-confirmed]`.
- Allowlist signals are passed per-call by the wiring code; centralized
  per-deployment config can be added by the wiring code reading from a
  config file.
- The scanner cannot be disabled by the agent. Only by removing the
  `scanMemoryContent` call from the wiring code (a code change, not a
  runtime toggle).
