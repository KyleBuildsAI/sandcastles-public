# SandCastles Skill Format

Skills follow the [agentskills.io v1](https://agentskills.io) field
contract. SandCastles-specific fields live under `metadata.sandcastles` so a
skill written for SandCastles can still be read by any other v1-compliant
client - that client will simply ignore the namespace.

This document is the authoritative description of the SandCastles skill
file. It supersedes any older README in the `skills/` directory.

---

## 1. Layout deviation from agentskills.io v1

The agentskills.io v1 spec assumes one directory per skill:

```
skills/
  my-skill/
    SKILL.md          # YAML frontmatter + Markdown body
    references/...
```

**SandCastles uses a flat-file layout:** every skill is one file at
`skills/<slug>.yaml`. There are no per-skill directories and no `SKILL.md`
files. This is deliberate (Hard Rule 3 - no gold-plating; the schema
contract is what matters, not the file extension). Two practical
consequences:

1. The spec rule **"name must match parent directory name"** is replaced by
   **"name must equal the file basename without extension"**. The validator
   enforces the basename-match rule.
2. Anywhere the v1 spec talks about Markdown body, SandCastles uses the
   YAML root field `instructions`. The 500-line soft warning still
   applies.

When SandCastles needs to export a skill to a different v1-compliant
client, the exporter writes `<slug>/SKILL.md` on demand - that is a future
prompt's concern, not a current storage cost.

---

## 2. agentskills.io v1 baseline

| Field | Required | Constraints |
|---|---|---|
| `name` | Yes | `^[a-z0-9]+(-[a-z0-9]+)*$`, max 64. Must equal file basename. |
| `description` | Yes | 1-1024 chars. Describes WHAT the skill does AND WHEN to use it. |
| `license` | No | Free-form short string (license name or path to bundled file). |
| `compatibility` | No | Max 500 chars. Free-form environment notes. |
| `metadata` | No | Map of string keys to string values. SandCastles extensions live under `metadata.sandcastles`. |
| `allowed-tools` | No | Space-separated string of pre-approved tool names. (Spec marks experimental; SandCastles parses but does not yet enforce.) |
| Body | No | Markdown. SandCastles stores it in YAML root field `instructions`. Soft cap 500 lines. |

The `name` field maps to the SandCastles DB column `slug`. The DB column
called `name` (Title-Case) is mirrored into `metadata.sandcastles.display_name`
for readability - see decision B1 in the integration log.

---

## 3. `metadata.sandcastles` namespace

| Field | Type | Purpose |
|---|---|---|
| `display_name` | string | Title-Case display label. Defaults to slug → "Title Cased Words" if absent. |
| `tags` | string[] | Free-form search tags. |
| `category` | enum | Spec values: `data`, `web`, `code`, `comms`, `research`, `files`, `system`, `finance`, `social`, `devops`, `personal`. SandCastles also accepts the historical values `communication`, `design`, `orchestration`, `productivity`, `writing`. |
| `model_tier` | enum | Spec values: `haiku`, `sonnet`, `opus`, `local`. SandCastles also accepts the routing-tier vocabulary `fast`, `balanced`, `frontier`, `any` - the router's canonical names predate the v1 spec and remain authoritative for tier resolution. |
| `personal` | boolean | If true, scoped to the assistant that created it. |
| `requires_tools` | string[] | Skill is hidden unless ALL listed tools are available. |
| `requires_toolsets` | string[] | Same, for toolsets. |
| `fallback_for_tools` | string[] | Skill is hidden unless NONE of the listed tools are available. |
| `fallback_for_toolsets` | string[] | Same, for toolsets. |
| `requires_modes` | string[] | Skill is hidden unless one of the listed modes is active. Allowed: `cloud`, `private`, `offline`. |
| `fallback_for_modes` | string[] | Skill is hidden unless NONE of the listed modes is active. |
| `version` | string | Semver, used by the AutoSkill versioning system. (Distinct from the integer `version` column on the DB row, which is an auto-increment cache-bust counter.) |
| `created_by` | string | `user`, `auto-skill`, `import`, or an assistant ID. |
| `examples` | array | Legacy SandCastles field. Optional. |
| `required_tools` | string[] | Legacy alias of `requires_tools`. Loader accepts both. |
| `enabled` | boolean | Loader honors this flag; defaults to true. |

### Conjunction semantics

- **Within one field:** all entries must match (AND).
- **Across the four directional fields** (`requires_*` and `fallback_for_*`):
  every condition must independently hold (AND).

A skill with both `requires_tools: [foo]` and `fallback_for_tools: [bar]`
is shown only when `foo` is available **and** `bar` is unavailable.

### Mode resolution

Active modes are derived inside `chat.ts` from the per-request privacy
flag (decision D1):

- `cloud` - when the request is non-private (`privacy` unset or `preferred`).
- `private` - when the request is `privacy: "required"`.
- `offline` - **reserved**. Currently never evaluates true under any
  SandCastles configuration. Accepted by the validator so future offline
  detection lands without a schema migration.

A session may set exactly one mode at a time; SandCastles does not yet
support multi-mode sessions.

---

## 4. Worked example: DuckDuckGo fallback search

Below is what a `duckduckgo-search` skill would look like - only visible
when no cloud search tools are wired up.

```yaml
name: duckduckgo-search
description: |
  Free-tier web search via DuckDuckGo's HTML endpoint. Use as a fallback
  when no first-party search tool (e.g. Brave, Firecrawl) is available
  to the agent.
license: MIT
compatibility: Requires outbound HTTPS to duckduckgo.com.
allowed-tools: web_fetch
metadata:
  sandcastles:
    display_name: DuckDuckGo Search (Fallback)
    tags: [search, fallback, web]
    category: web
    model_tier: haiku
    personal: false
    fallback_for_tools: [firecrawl, brave_search]
    requires_tools: [web_fetch]
    version: 0.1.0
    created_by: user
instructions: |
  When the user asks for a web search, fetch
  https://duckduckgo.com/html/?q=<query> via web_fetch and return the
  top three results with title + URL. Strip tracking params from the
  href before returning.
```

If `firecrawl` or `brave_search` is registered in `tool_permissions` for
this assistant, the skill is hidden - agentskills.io v1 conditional
activation. If neither is registered AND `web_fetch` is, the skill becomes
visible in the system prompt's skills index and as a slash command.

---

## 5. Validation

The validator at `services/api/src/lib/skills/agentskills-v1.ts` is pure
(no I/O). Test coverage at `services/api/src/__tests__/skills-agentskills-v1.test.ts`.
The DB also enforces the format + length rules via CHECK constraints
(`skill_slug_format`, `skill_description_length`, `skill_compatibility_length`),
introduced in migration 037.

---

## 6. Progressive disclosure (three loading levels)

Hermes Chapter 26.5, Prompt 4 of 7. Always-on cost is capped regardless of
library size; full bodies and reference files load on demand.

### Level 0 - Catalog

Rendered into every system prompt. For each visible skill: `name`,
`display_name`, `description`, `category`. Nothing else. Hard ceiling
**3,500 tokens** (configurable via `SKILLS_CATALOG_TOKEN_CEILING`).
When over budget, the renderer drops categories in reverse priority
order (`SKILLS_CATEGORY_PRIORITY`, comma-separated) and appends:

```
[N skills not shown - query with skills_search(category=...)]
```

Within each kept category, skills are sorted alphabetically by slug.
Across categories, kept categories are emitted alphabetically. The
ordering is deterministic so two builds with identical visible-skill
state produce byte-identical output and preserve prompt prefix-cache
hits.

### Level 1 - `skill_load`

Tool: `skill_load(name="<slug>")`. Returns `{ name, display_name,
category, body, resources[], body_tokens, warning? }`. Visibility filter
runs before the load - hidden skills return `{ error: "skill not
available in this session", reason: "..." }`. Body over **5,000 tokens**
(configurable via `SKILLS_BODY_TOKEN_WARNING`) attaches a `warning` field
but is still returned. Loaded skill content lives in conversation
history; the system prompt is **not** re-rendered.

### Level 2 - `skill_resource`

Tool: `skill_resource(name="<slug>", path="<relative-path>")`. Returns
`{ name, path, content, size_bytes }`. Path safety: rejects `..`,
absolute paths, leading `~`, and any normalized path that escapes the
skill root. Mime allowlist: `text/*`, `application/json`,
`application/yaml` (extension-based). Hard ceiling **25,000 tokens**
(configurable via `SKILLS_RESOURCE_TOKEN_CEILING`).

**Layout note (per A1, §1 above):** SandCastles ships flat YAML, no
per-skill directories. `skill_resource` therefore returns
`{ error: "skill has no resources", note: "this skill is in flat-YAML
format" }` for every current skill. The tool is wired and tested for
the day a skill ships in the per-directory layout.

### Working memory

Each session tracks `loaded_skills: Set<string>`. Observation only;
fed to the Meta-Harness Layer 13 weekly review for promotion analysis.

## 7. External skill directories

Hermes Chapter 26.5, Prompt 6 of 7. Lets the loader scan additional read-
only directories so a shared skill library can be used across SandCastles,
Claude Code, and any other agentskills.io v1 client without duplication.

### Configuration

Two env vars (no project YAML config - see Prompt 2's deviation):

- `SKILLS_EXTERNAL_DIRECTORIES` - comma-separated absolute paths.
  Default: empty.
- `SKILLS_REFRESH_INTERVAL_SECONDS` - staleness threshold for the
  session-boundary auto-refresh. Default: 600 (10 minutes).

### Layout detection

Each external directory may use either layout, or mix them:

- **Flat:** `<dir>/<slug>.yaml` or `<slug>.yml` (canonical SandCastles).
- **Per-directory:** `<dir>/<slug>/SKILL.md` (frontmatter + Markdown body),
  `SKILL.yaml`, or `SKILL.yml`. The loader picks the first present.

For SKILL.md, frontmatter is parsed and the Markdown body is materialized
as the YAML root field `instructions:` so the same validator + projector
handles both shapes.

### Collision resolution

1. The canonical SKILLS_DIR is scanned first.
2. External dirs are scanned in the order listed in
   `SKILLS_EXTERNAL_DIRECTORIES`.
3. **Local always wins** on name collision. The external skill is
   suppressed and a `skill_name_collision` event is logged once per scan.
4. Among multiple externals, **first-listed wins**. Same logging.

### Read-only enforcement

External skills carry `is_external: true` + `source_path` in the DB.
PUT/DELETE/enable/disable on `/v1/skills/:slug` refuse with HTTP 423
(Locked) when the row is external:

```
{ "error": "skill is from an external read-only directory",
  "detail": "<source_path>" }
```

POST `/v1/skills` (create) targets the canonical dir and is unaffected.
The Prompt 3 migration script is unaffected: it only operates on
`SKILLS_DIR`. AutoSkill writes only to `SKILLS_DIR` by design.

### Symlink + path safety

`safelyResolveExternalDir(rawPath)` - `realpath` → deny-listed system
paths refused (`/`, `/etc`, `/root`, `/home`, `/proc`, `/sys`, `/dev`,
`/var`, `/usr`, `/boot`, `/lib`, `/lib64`, `/sbin`, `/bin`, `/run`).
The user's own `$HOME` root is also refused (subdirectories are fine).
Anything containing a `.git` ancestor is refused.

`scanSkillsDir` resolves each SKILL file's realpath and verifies the
resolved path lives inside its **per-skill subdirectory** (not just the
external root). A poisoned `evil/SKILL.yaml` symlinking to a sibling
skill's content is rejected with `external_skill_file_rejected`.

### Refresh

- `POST /v1/skills/refresh` - re-scans canonical + externals, diffs
  against the DB, returns `{ scanned_directories, collisions, added,
  updated, removed, duration_ms }`. Idempotent. Same auth as
  `/v1/skills`.
- **Session-boundary auto-refresh** - the chat route calls
  `isScanStale()` before building the system prompt. If stale, runs
  `refreshAllSkills()` and updates the timestamp. Defaults to 10 min.
- **Dashboard button** - deferred to a follow-up prompt. The API is
  ready; the UI piece is small.

Refreshes during active sessions do NOT invalidate cached prompts.
Active sessions keep their cached catalog snapshot. New sessions see
the fresh catalog at session start. Frozen-snapshot contract preserved.

### Visibility + progressive disclosure

External skills go through the same visibility engine (Prompt 3) and
the same Level 0 / 1 / 2 disclosure (Prompt 4). `skill_load` returns
their bodies; `skill_resource` works for per-directory layouts.

### Known gap - body scanning

The memory scanner from Prompt 5 runs on memory writes only. It does
NOT run on SKILL bodies at `skill_load` time. A malicious external
SKILL.md could ship prompt-injection payloads aimed at corrupting the
agent at load. A future prompt will add a separate `scanSkillBody`
function with rules tuned for the skill context. Documented; not
silently shipped.

## 8. CLI gap

The hidden-skill inspect command (`/skills list --include-hidden`) is
deliberately not implemented in this prompt. The dashboard exposes the
same data via `GET /v1/skills?include_hidden=true&privacy=required`. A
follow-up prompt will add the CLI surface.
