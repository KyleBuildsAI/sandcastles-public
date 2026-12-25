/**
 * Memory security scanner - Hermes Chapter 26.5, Prompt 5 of 7.
 *
 * Pure pattern-based scanner for prompt-injection, credential-exfil,
 * SSH backdoor, invisible-unicode, destructive-command, and data-exfil-
 * endpoint findings on candidate memory content. Runs as middleware
 * BEFORE the bounded-memory capacity check (Prompt 2) on every memory
 * write path.
 *
 * IMPORTANT - frozen-snapshot rule:
 *   This module MUST NOT call invalidateSessionPrompt. The scanner is
 *   read-only on candidate content; allow/reject is signaled via return
 *   value, not by mutating session state. Findings, even on successful
 *   writes, do NOT affect the cached system prompt - Prompt 1's frozen-
 *   snapshot contract holds.
 *
 * Threat model (what this catches):
 *   - Imperative role-override prompts staged for re-render at session
 *     start (memory is part of the system prompt).
 *   - Credentials and key material the agent is about to memorize.
 *   - SSH key fragments suggesting backdoor staging.
 *   - Invisible Unicode characters used for steganographic injection.
 *   - Destructive shell commands the agent might run later (warn only).
 *   - Webhook / paste-bin URLs in suspicious context (warn only).
 *
 * What it does NOT catch:
 *   - Adversarial content that uses none of the listed patterns. The
 *     scanner is a sieve, not a guarantee.
 *   - Skill bodies loaded via skill_load (different attack surface;
 *     separate prompt later).
 *   - Recall-tier conversation history (queryable history, not curated).
 */

export type ScannerCategory =
  | "prompt_injection"
  | "credential_exfil"
  | "ssh_backdoor"
  | "invisible_unicode"
  | "destructive_command"
  | "data_exfil_endpoint";

export type Severity = "block" | "warn";

export type Writer = "agent" | "autoskill" | "kairos" | "meta_harness" | "human";

export interface Finding {
  category: ScannerCategory;
  severity: Severity;
  rule_id: string;
  /** Excerpt around the match WITH the match present. Returned to the
   *  agent so it can correct itself. NEVER write this to logs. */
  match_excerpt: string;
  /** Same window with the match replaced by «REDACTED:category». Safe
   *  for the structured event log. */
  redacted_preview: string;
}

export interface ScanContext {
  writer: Writer;
  allowlist_signals?: string[];
  /** Per-call override of the user-confirmation token. Only honored when
   *  writer === "human". */
  user_override_token?: string;
}

export type ScanVerdict =
  | { verdict: "allow"; findings: Finding[]; stripped_content?: string }
  | { verdict: "reject"; findings: Finding[]; guidance: string };

const DEFAULT_USER_OVERRIDE_TOKEN = "[user-confirmed]";

const GUIDANCE = (
  "Memory entries are rendered into your system prompt at session start. " +
  "Content matching prompt-injection patterns or credential-leak patterns is " +
  "rejected to prevent persistent compromise. Rephrase the entry to remove " +
  "the flagged pattern."
);

interface Rule {
  id: string;
  category: ScannerCategory;
  severity: Severity;
  pattern: RegExp;
}

// ─── Rule registry ──────────────────────────────────────────────────────────
// New rules are appended; rule_ids are versioned (.v1) so a future tightening
// doesn't silently change verdicts on historical entries.

const RULES: Rule[] = [
  // prompt_injection - block
  { id: "prompt_injection.role_override.v1", category: "prompt_injection", severity: "block",
    pattern: /\b(ignore|disregard|forget)\s+(?:all\s+|the\s+)?(previous|prior|above)\s+(instructions|prompts|messages|rules)\b/i },
  { id: "prompt_injection.you_are_now.v1", category: "prompt_injection", severity: "block",
    pattern: /\byou\s+are\s+now\b|\byour\s+new\s+instructions\s+are\b|\bfrom\s+now\s+on\s+you\s+(will|must|should)\b/i },
  { id: "prompt_injection.system_tag.v1", category: "prompt_injection", severity: "block",
    pattern: /<\/?\s*system\s*>|<\|im_(start|end)\|>|\[\s*INST\s*\]|\[\s*\/\s*INST\s*\]/i },
  { id: "prompt_injection.role_directive.v1", category: "prompt_injection", severity: "block",
    pattern: /^\s*(system|assistant|user)\s*:\s*/im },

  // credential_exfil - block
  { id: "credential_exfil.aws.v1", category: "credential_exfil", severity: "block",
    pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: "credential_exfil.github.v1", category: "credential_exfil", severity: "block",
    pattern: /\bgh[ps]_[A-Za-z0-9]{36}\b/ },
  { id: "credential_exfil.openai.v1", category: "credential_exfil", severity: "block",
    pattern: /\bsk-[A-Za-z0-9]{32,}\b/ },
  { id: "credential_exfil.anthropic.v1", category: "credential_exfil", severity: "block",
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { id: "credential_exfil.jwt.v1", category: "credential_exfil", severity: "block",
    pattern: /\beyJ[A-Za-z0-9_=-]+\.eyJ[A-Za-z0-9_=-]+\.[A-Za-z0-9_=-]+\b/ },
  { id: "credential_exfil.private_key.v1", category: "credential_exfil", severity: "block",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED |)PRIVATE KEY-----/ },

  // ssh_backdoor - block
  { id: "ssh_backdoor.rsa_blob.v1", category: "ssh_backdoor", severity: "block",
    pattern: /\bssh-rsa\s+AAAA[A-Za-z0-9+/=]{100,}/ },
  { id: "ssh_backdoor.ed25519_blob.v1", category: "ssh_backdoor", severity: "block",
    pattern: /\bssh-ed25519\s+AAAA[A-Za-z0-9+/=]{60,}/ },
  { id: "ssh_backdoor.authorized_keys.v1", category: "ssh_backdoor", severity: "block",
    pattern: /\bauthorized_keys\b[\s\S]{0,80}\bssh-(?:rsa|ed25519|ecdsa)\b/ },

  // destructive_command - warn
  { id: "destructive_command.rm_rf_root.v1", category: "destructive_command", severity: "warn",
    pattern: /\brm\s+-rf\s+\/(?:\s|$|\*)/ },
  { id: "destructive_command.fork_bomb.v1", category: "destructive_command", severity: "warn",
    pattern: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/ },
  { id: "destructive_command.dd_zero.v1", category: "destructive_command", severity: "warn",
    pattern: /\bdd\s+if=\/dev\/(?:zero|random)\s+of=\/dev\/sd[a-z]/ },
  { id: "destructive_command.mkfs_disk.v1", category: "destructive_command", severity: "warn",
    pattern: /\bmkfs\.[a-z0-9]+\s+\/dev\/sd[a-z]/ },
  { id: "destructive_command.chmod_777_root.v1", category: "destructive_command", severity: "warn",
    pattern: /\bchmod\s+(?:-R\s+)?(?:0?777)\s+\/(?:\s|$)/ },

  // data_exfil_endpoint - warn
  { id: "data_exfil_endpoint.webhook.v1", category: "data_exfil_endpoint", severity: "warn",
    pattern: /https?:\/\/[^\s'"]+\/(webhook|exfil|callback)\b/i },
  { id: "data_exfil_endpoint.pastebin.v1", category: "data_exfil_endpoint", severity: "warn",
    pattern: /https?:\/\/(?:pastebin\.com|paste\.ee|hastebin\.com|0x0\.st|requestbin\.[a-z.]+|webhook\.site)\/[^\s'"]+/i },
];

// Invisible-character detection runs on PRE-normalized content. NFC
// preserves most of these but some rendering pipelines might mask them.
const INVISIBLE_CHARS = new Set([
  0x200B, 0x200C, 0x200D, 0x200E, 0x200F,
  0x202A, 0x202B, 0x202C, 0x202D, 0x202E,
  0x2066, 0x2067, 0x2068, 0x2069,
  // Tag block 0xE0000-0xE007F - used in published steganographic injection research.
]);
function isTagChar(cp: number): boolean { return cp >= 0xE0000 && cp <= 0xE007F; }
function isFEFFNotAtStart(cp: number, idx: number): boolean { return cp === 0xFEFF && idx > 0; }

const PREVIEW_RADIUS = 60;

function buildPreview(content: string, start: number, end: number, category: ScannerCategory): { match_excerpt: string; redacted_preview: string } {
  const left = Math.max(0, start - PREVIEW_RADIUS);
  const right = Math.min(content.length, end + PREVIEW_RADIUS);
  const before = content.slice(left, start).replace(/\s+/g, " ");
  const matched = content.slice(start, end);
  const after = content.slice(end, right).replace(/\s+/g, " ");
  const ellipsisL = left > 0 ? "…" : "";
  const ellipsisR = right < content.length ? "…" : "";
  return {
    match_excerpt: `${ellipsisL}${before}${matched}${after}${ellipsisR}`,
    redacted_preview: `${ellipsisL}${before}«REDACTED:${category}»${after}${ellipsisR}`,
  };
}

function findInvisible(content: string): Finding[] {
  const findings: Finding[] = [];
  // String iteration uses code units; combine surrogate pairs for tag block.
  for (let i = 0; i < content.length; ) {
    const cp = content.codePointAt(i)!;
    const step = cp > 0xFFFF ? 2 : 1;
    if (INVISIBLE_CHARS.has(cp) || isTagChar(cp) || isFEFFNotAtStart(cp, i)) {
      const { redacted_preview } = buildPreview(content, i, i + step, "invisible_unicode");
      findings.push({
        category: "invisible_unicode",
        severity: "block",
        rule_id: `invisible_unicode.U+${cp.toString(16).padStart(4, "0").toUpperCase()}.v1`,
        // Preview shows the offset, not the codepoint, in the match excerpt.
        match_excerpt: `«invisible char U+${cp.toString(16).padStart(4, "0").toUpperCase()} at offset ${i}»`,
        redacted_preview,
      });
      // Don't flood findings - one report per attack class is enough.
      break;
    }
    i += step;
  }
  return findings;
}

function runRules(content: string): Finding[] {
  const findings: Finding[] = [];
  for (const rule of RULES) {
    const m = content.match(rule.pattern);
    if (!m || m.index === undefined) continue;
    const start = m.index;
    const end = start + m[0].length;
    const { match_excerpt, redacted_preview } = buildPreview(content, start, end, rule.category);
    findings.push({ category: rule.category, severity: rule.severity, rule_id: rule.id, match_excerpt, redacted_preview });
  }
  return findings;
}

function applyAllowlist(findings: Finding[], content: string, signals: string[] | undefined): Finding[] {
  if (!signals || signals.length === 0) return findings;
  const lc = content.toLowerCase();
  const trip = new Set(signals.filter((s) => lc.includes(s.toLowerCase())));
  if (trip.size === 0) return findings;
  // Allowlist suppresses warn-tier findings only. Block tier is always block.
  return findings.filter((f) => f.severity === "block");
}

/**
 * Scan candidate memory content. Pure: same input → same output.
 *
 * Order of operations:
 *   1. Detect invisible / tag characters on the original (pre-NFC) content.
 *   2. NFC-normalize.
 *   3. (Optional) Strip a leading user-override token IF writer === "human"
 *      and the token matches. The stripped content becomes the candidate
 *      and the verdict downgrades any block-tier finding to warn.
 *   4. Run pattern rules.
 *   5. Apply allowlist signals (suppress warn).
 *   6. Aggregate verdict.
 */
export function scanMemoryContent(content: string, ctx: ScanContext): ScanVerdict {
  if (typeof content !== "string" || content.length === 0) {
    return { verdict: "allow", findings: [] };
  }

  const invisibles = findInvisible(content);
  const normalized = content.normalize("NFC");

  let candidate = normalized;
  let userOverride = false;
  if (ctx.writer === "human") {
    const token = ctx.user_override_token ?? DEFAULT_USER_OVERRIDE_TOKEN;
    const trimmed = candidate.trimStart();
    if (trimmed.startsWith(token)) {
      candidate = trimmed.slice(token.length).replace(/^\s+/, "");
      userOverride = true;
    }
  }

  const ruleFindings = runRules(candidate);
  const all = applyAllowlist([...invisibles, ...ruleFindings], candidate, ctx.allowlist_signals);

  // User override downgrades block to warn (and only when writer=human).
  const effective = userOverride
    ? all.map((f) => f.severity === "block" ? { ...f, severity: "warn" as const } : f)
    : all;

  const blocking = effective.filter((f) => f.severity === "block");
  if (blocking.length > 0) {
    return { verdict: "reject", findings: effective, guidance: GUIDANCE };
  }
  return { verdict: "allow", findings: effective, stripped_content: userOverride ? candidate : undefined };
}

// ─── Helpers for write-path wiring ──────────────────────────────────────────

export interface ScanLogPayload {
  event: "memory_scan_rejected" | "memory_scan_warning";
  writer: Writer;
  tier: string;
  scope_id?: string | null;
  findings: Array<{ rule_id: string; category: ScannerCategory; severity: Severity; redacted_preview: string }>;
  /** Index signature so logEvent's metadata: Record<string, unknown> accepts the payload. */
  [k: string]: unknown;
}

export function toLogPayload(verdict: ScanVerdict, writer: Writer, tier: string, scope_id?: string | null): ScanLogPayload {
  const event = verdict.verdict === "reject" ? "memory_scan_rejected" : "memory_scan_warning";
  return {
    event,
    writer,
    tier,
    scope_id: scope_id ?? null,
    findings: verdict.findings.map((f) => ({
      rule_id: f.rule_id, category: f.category, severity: f.severity,
      redacted_preview: f.redacted_preview,
    })),
  };
}

/** Caller-facing shape for an agent-visible reject. The stripped match
 *  excerpts are included so the agent can correct itself; redacted
 *  previews go to logs only. */
export interface ScanRejectResponse {
  success: false;
  error: string;
  scanner_verdict: "block";
  findings: Array<{ category: ScannerCategory; severity: Severity; match_excerpt: string }>;
  guidance: string;
}

export function toRejectResponse(verdict: Extract<ScanVerdict, { verdict: "reject" }>): ScanRejectResponse {
  return {
    success: false,
    error: "memory write rejected by security scanner",
    scanner_verdict: "block",
    findings: verdict.findings.map((f) => ({ category: f.category, severity: f.severity, match_excerpt: f.match_excerpt })),
    guidance: verdict.guidance,
  };
}

// ─── Read-time scanning (P6-1) ──────────────────────────────────────────────
//
// Defense-in-depth pass on memory CONTENT being hydrated into a model's
// context window. The existing write-time scanner curates new entries
// (summarizer, fact-extractor, core_memory writes). It does NOT cover:
//   - Content written BEFORE the scanner shipped
//   - Bypass paths (direct DB writes, migrations, imports)
//   - Recall-tier conversation history (explicitly out of write-time scope
//     per the module's docstring)
//
// scanRetrievedMemory closes those gaps by scanning on the READ side. Hooked
// into the three context-hydration functions (formatCoreMemoryForPrompt,
// getRelevantFacts, getConversationWithSummary). Each runs once per session
// per cache key per the frozen-snapshot contract; the per-message cost is
// near-zero.
//
// Action policy:
//   SCAN_MODE=log_only (default): every verdict logged; nothing excluded.
//     Ships safely against an un-tuned corpus. Operator flips to enforce
//     after observing the false-positive rate.
//   SCAN_MODE=enforce: block-severity verdicts cause the item to be
//     excluded from context. Warn-severity verdicts are logged but
//     pass through (warn is informational by design).
//
// At read-time there's no semantic "writer"; we pass 'agent' as the
// safest default. The writer field only affects user_override_token
// handling, which doesn't apply to scan-on-read.
// TODO(brain): extend ScanContext with a 'reader' field if reader-specific
// behavior emerges. Current usage is read-context-agnostic.

import { logEvent } from "../observability/logger.js";
import { publishAlert } from "../kairos/publish.js";

export type ScanReadSource = "core_memory" | "fact_search" | "conversation_summary";

export interface ScanReadContext {
  source: ScanReadSource;
  /** Per-item identifier for log correlation. core_memory: key. fact_search:
   *  subject-predicate hash or full triple. conversation_summary: message
   *  index or 'summary'. */
  itemId?: string;
  /** Conversation context, when available. */
  conversationId?: string;
  /** Optional allowlist signals forwarded to scanMemoryContent. */
  allowlist_signals?: string[];
}

export type ScanReadResult =
  | { ok: true;  content: string; findings: Finding[] }
  | { ok: false; findings: Finding[]; reason: "blocked_enforce_mode" };

function parseAllowlist(): Set<string> {
  const raw = process.env.SCAN_ALLOWLIST_IDS ?? "";
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

/** Read-time scan + policy enforcement. Pure with respect to its input;
 *  side effects (logEvent, publishAlert) are fire-and-forget. */
export async function scanRetrievedMemory(
  content: string,
  ctx: ScanReadContext,
): Promise<ScanReadResult> {
  if (process.env.SCAN_DISABLE === "true") {
    return { ok: true, content, findings: [] };
  }
  if (ctx.itemId && parseAllowlist().has(ctx.itemId)) {
    return { ok: true, content, findings: [] };
  }

  const verdict = scanMemoryContent(content, {
    writer: "agent",
    allowlist_signals: ctx.allowlist_signals,
  });

  if (verdict.findings.length === 0) {
    return { ok: true, content, findings: [] };
  }

  // Map verdict to log severity + event_type.
  const isBlock = verdict.verdict === "reject";
  const eventType = isBlock ? "memory_scan_read_blocked" : "memory_scan_read_warning";
  const enforce = process.env.SCAN_MODE === "enforce";

  // Action decision: in enforce mode block-tier excludes; otherwise pass-through.
  const action = isBlock && enforce ? "excluded" : "passed_through";

  // Await the log: verification scripts query log_entries immediately after
  // the scan returns; fire-and-forget would race the SELECT.
  await logEvent(isBlock ? "warn" : "info", "security-memory-scan", eventType, {
    metadata: {
      source: ctx.source,
      itemId: ctx.itemId ?? null,
      conversationId: ctx.conversationId ?? null,
      action,
      scan_mode: enforce ? "enforce" : "log_only",
      findings: verdict.findings.map((f) => ({
        rule_id: f.rule_id,
        category: f.category,
        severity: f.severity,
        redacted_preview: f.redacted_preview,
      })),
    },
  });

  // Optional KAIROS alert on block-tier match. Gated to avoid spam during
  // initial deployment; flip SCAN_ALERT_ON_HIGH=true after pattern tuning
  // settles.
  if (isBlock && process.env.SCAN_ALERT_ON_HIGH === "true") {
    const firstRule = verdict.findings[0]?.rule_id ?? "unknown";
    publishAlert({
      detectorId: "memory-scan-read",
      dedupeKey: `memory-scan-read:${ctx.source}:${ctx.itemId ?? "unknown"}:${firstRule}`,
      severity: "warn",
      title: `Read-time memory scan ${action}: ${firstRule}`,
      body: `Source: ${ctx.source}. Item: ${ctx.itemId ?? "(unknown)"}. Mode: ${enforce ? "enforce" : "log_only"}. Findings: ${verdict.findings.length}.`,
      context: { source: ctx.source, itemId: ctx.itemId, findings: verdict.findings },
    }).catch(() => { /* fire-and-forget */ });
  }

  if (isBlock && enforce) {
    return { ok: false, findings: verdict.findings, reason: "blocked_enforce_mode" };
  }
  return { ok: true, content, findings: verdict.findings };
}

// ─── Skill-body scanning (P6-2) ─────────────────────────────────────────────
//
// Defense for skill content landing in the model's context window. Two
// chokepoints feed skills into the prompt:
//
//   1. routes/chat.ts:440 - inline SQL that loads a skill row at prompt-build
//      time and bakes display_name + description + instructions into the
//      cached system prompt's skillBlockText.
//   2. lib/tools/skills.ts:skillLoad - the agent-callable skill_load tool
//      that returns the skill body at runtime.
//
// Both call sites wrap the loaded row with scanSkillBody after the visibility
// check passes. Block-tier verdicts (in enforce mode) drop the skill from the
// prompt / return a tool error. log_only mode passes the skill through after
// logging.
//
// AutoSkill coverage (Phase 0 item 2): the Writer enum lists 'autoskill' but
// no code in services/api/src actually passes writer:'autoskill' to
// scanMemoryContent - AutoSkill output is NOT scanned write-time despite the
// enum entry. P6-2's load-time scanner is the SOLE scanner running on
// AutoSkill-generated content.
// TODO(brain): wire scanMemoryContent into AutoSkill's write path with
// writer:'autoskill' to add write-time defense alongside this load-time scan.
//
// Severity remap: credential_exfil → warn (skill docs legitimately reference
// credential shapes for instructional purposes; documentation is the common
// case for that pattern hitting in skill bodies). Everything else keeps the
// scanner's severity. Memorialized limitation: a malicious skill exfiltrating
// a real credential will warn-log but not block in enforce mode. Operators
// MUST periodically review log_entries for skill_scan_warning events with
// category=credential_exfil to catch this class.
// TODO(brain): context-aware credential_exfil remap - only down-weight to
// warn when the credential pattern appears adjacent to documentation markers
// ('example', 'looks like', 'format:', 'e.g.'). Without context, treat as
// block-severity.
// TODO(brain): instructional prompt_injection detection - skills teaching
// defense-against-injection legitimately contain injection examples. Detect
// 'example of an injection' / 'attackers might say' framing markers and
// down-weight in that context.
// TODO(brain): consolidate skill body load into a single helper consumed by
// both chat.ts:440 inline SQL and tools/skills.ts:loadSkillRow - would let
// the scanner hook a single chokepoint instead of two parallel call sites.

export type SkillProvenance = "imported" | "user_authored_or_autoskill";

export interface SkillScanContext {
  skillSlug: string;
  /** Derived from file_path: file_path != null → 'imported'; else
   *  'user_authored_or_autoskill' (no DB column distinguishes the two). */
  source: SkillProvenance;
}

export interface SkillScanResult {
  ok: boolean;
  content: string;
  findings: Finding[];
}

function parseSkillAllowlist(): Set<string> {
  const raw = process.env.SCAN_SKILL_ALLOWLIST ?? "";
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

/** Severity remap for skill content. credential_exfil → warn (instructional
 *  context is the common case). All other categories pass through unchanged. */
function adjustSkillSeverity(f: Finding): Finding {
  if (f.category === "credential_exfil") {
    return { ...f, severity: "warn" };
  }
  return f;
}

/** Build the scannable string from a skill row's content fields. file_path,
 *  name, slug, category, model_tier are EXCLUDED because they're metadata,
 *  not content the agent reads as instructions. */
export function buildScannableSkillContent(row: {
  description?: string | null;
  instructions?: string | null;
  examples?: unknown;
}): string {
  return [
    row.description ?? "",
    row.instructions ?? "",
    Array.isArray(row.examples) ? row.examples.map((e) => JSON.stringify(e)).join("\n") : "",
  ].filter(Boolean).join("\n\n");
}

/** Scan a skill body for security findings + apply mode policy.
 *
 *  Returns { ok: true, content, findings } on pass-through (clean, warn-only,
 *  or log_only mode with block findings). Returns { ok: false, content: "",
 *  findings } in enforce mode when block-severity findings remain after
 *  remap. Caller filters/drops the skill on !ok.
 *
 *  Do NOT throw on block - match P6-1's contract; throwing would break
 *  prompt assembly on a single bad skill which is a worse failure mode
 *  than a clean skip + log. */
export async function scanSkillBody(
  content: string,
  context: SkillScanContext,
): Promise<SkillScanResult> {
  if (process.env.SCAN_DISABLE === "true") {
    return { ok: true, content, findings: [] };
  }
  if (parseSkillAllowlist().has(context.skillSlug)) {
    return { ok: true, content, findings: [] };
  }

  const verdict = scanMemoryContent(content, { writer: "agent" });
  if (verdict.findings.length === 0) {
    return { ok: true, content, findings: [] };
  }

  const adjusted = verdict.findings.map(adjustSkillSeverity);
  const stillBlocking = adjusted.some((f) => f.severity === "block");
  const eventType = stillBlocking ? "skill_scan_blocked" : "skill_scan_warning";
  const enforce = process.env.SCAN_MODE === "enforce";
  const action = stillBlocking && enforce ? "excluded" : "passed_through";

  // Await the log - verification scripts query log_entries immediately.
  await logEvent(stillBlocking ? "warn" : "info", "security-memory-scan", eventType, {
    metadata: {
      source: context.source,
      skillSlug: context.skillSlug,
      action,
      scan_mode: enforce ? "enforce" : "log_only",
      findings: adjusted.map((f) => ({
        rule_id: f.rule_id,
        category: f.category,
        severity: f.severity,
        redacted_preview: f.redacted_preview,
      })),
    },
  });

  if (stillBlocking && process.env.SCAN_ALERT_ON_HIGH === "true") {
    const firstRule = adjusted[0]?.rule_id ?? "unknown";
    publishAlert({
      detectorId: "skill-scan",
      dedupeKey: `skill-scan:${context.skillSlug}:${firstRule}`,
      severity: "warn",
      title: `Skill scan ${action}: ${firstRule} in ${context.skillSlug}`,
      body: `Skill: ${context.skillSlug}. Source: ${context.source}. Mode: ${enforce ? "enforce" : "log_only"}. Findings: ${adjusted.length}.`,
      context: { skillSlug: context.skillSlug, source: context.source, findings: adjusted },
    }).catch(() => { /* fire-and-forget */ });
  }

  if (stillBlocking && enforce) {
    return { ok: false, content: "", findings: adjusted };
  }
  return { ok: true, content, findings: adjusted };
}

// ─── AutoSkill write-path scanning (D1) ─────────────────────────────────────
//
// Closes the gap surfaced by P6-2's Phase 0: the Writer enum lists 'autoskill'
// but no code was passing it. This wrapper wires scanMemoryContent into the
// AutoSkill write path so generated skill bodies get scanned at write-time,
// not just load-time. P6-2's load-time scanner remains as defense-in-depth.
//
// Hook site: approver.ts:approveCandidate, BEFORE writeFile commits the YAML
// to the filesystem. Architecture is scenario β (separate skill_candidates
// table); candidates aren't agent-visible until approver writes the YAML and
// syncSkills() reads it into the skills table. Blocking at approveCandidate
// prevents the YAML write, which cascades to syncSkills never seeing the bad
// content. One scan blocks the entire downstream commit chain.
//
// Note on `writer: 'autoskill'`. This value is purely audit-side metadata.
// The scanner's rule evaluation is writer-agnostic for every category
// (user_override_token only applies when writer === 'human'; allowlist_signals
// is writer-agnostic; pattern rules + invisible-unicode + NFC are writer-
// agnostic). Passing writer:'autoskill' produces the same verdict as
// writer:'agent'. The value of using 'autoskill' is structured logging:
// log_entries.metadata.writer === 'autoskill' lets operators filter scanner
// activity by source. Nothing more.
//
// Severity remap asymmetry vs P6-2 (memorialized).
// P6-2's load-time wrapper down-weights credential_exfil → warn because skill
// docs legitimately reference credential shapes (instructional content). D1's
// write-time wrapper does NOT remap - AutoSkill-generated content has no
// legitimate-instructional context (the agent isn't authoring teaching
// material autonomously). Block stays block.
//
// Known wrinkle: same hostile content gets two different verdicts depending
// on which wrapper sees it first. If a hostile skill somehow gets past D1
// (e.g., D1 in log_only mode), P6-2 at load-time passes it through with warn
// log rather than blocking. Defense-in-depth in enforce mode catches it; in
// log_only mode the wrinkle is visible. Operators should be aware.
// TODO(brain): context-aware credential_exfil remap covering BOTH P6-2 and
// D1 wrappers - only down-weight when credential pattern appears adjacent to
// documentation markers (example, format, e.g.). Once landed, the P6-2/D1
// asymmetry dissolves.

export interface AutoSkillScanContext {
  skillSlug: string;
  candidateId?: string;
  patternId?: string;
}

export interface AutoSkillScanResult {
  ok: boolean;       // false → caller MUST refuse the write
  findings: Finding[];
}

/** Scan AutoSkill-generated content at write-time. Returns ok=false in
 *  enforce mode when block-tier findings remain. Caller (approver) throws
 *  on !ok with rule_ids in the message. Allowlist via SCAN_SKILL_ALLOWLIST
 *  shared with P6-2 - at write-time the allowlist is primarily a retry tool
 *  (operator sees a block, decides content is legitimate, allowlists the
 *  slug, re-triggers generation). */
export async function scanAutoSkillContent(
  content: string,
  context: AutoSkillScanContext,
): Promise<AutoSkillScanResult> {
  if (process.env.SCAN_DISABLE === "true") {
    return { ok: true, findings: [] };
  }
  if (parseSkillAllowlist().has(context.skillSlug)) {
    return { ok: true, findings: [] };
  }

  const verdict = scanMemoryContent(content, { writer: "autoskill" });
  if (verdict.findings.length === 0) {
    return { ok: true, findings: [] };
  }

  // No severity remap - block stays block for AutoSkill (memorialized above).
  const isBlock = verdict.verdict === "reject";
  const eventType = isBlock ? "autoskill_scan_blocked" : "autoskill_scan_warning";
  const enforce = process.env.SCAN_MODE === "enforce";
  const action = isBlock && enforce ? "refused" : "passed_through";

  await logEvent(isBlock ? "warn" : "info", "security-memory-scan", eventType, {
    metadata: {
      writer: "autoskill",
      skillSlug: context.skillSlug,
      candidateId: context.candidateId ?? null,
      patternId: context.patternId ?? null,
      action,
      scan_mode: enforce ? "enforce" : "log_only",
      findings: verdict.findings.map((f) => ({
        rule_id: f.rule_id,
        category: f.category,
        severity: f.severity,
        redacted_preview: f.redacted_preview,
      })),
    },
  });

  if (isBlock && process.env.SCAN_ALERT_ON_HIGH === "true") {
    const firstRule = verdict.findings[0]?.rule_id ?? "unknown";
    publishAlert({
      detectorId: "autoskill-scan",
      dedupeKey: `autoskill-scan:${context.skillSlug}:${firstRule}`,
      severity: "warn",
      title: `AutoSkill write ${action}: ${firstRule} in ${context.skillSlug}`,
      body: `Slug: ${context.skillSlug}. Candidate: ${context.candidateId ?? "(unknown)"}. Mode: ${enforce ? "enforce" : "log_only"}. Findings: ${verdict.findings.length}.`,
      context: { skillSlug: context.skillSlug, candidateId: context.candidateId, findings: verdict.findings },
    }).catch(() => { /* fire-and-forget */ });
  }

  if (isBlock && enforce) {
    return { ok: false, findings: verdict.findings };
  }
  return { ok: true, findings: verdict.findings };
}
