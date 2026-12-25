# Sandy voice orchestrator

The public orchestrator runs inside the SandCastles API container.
The private Home Bridge, sandbridge, belongs in its own container.
Private addresses, hardware identifiers and integration credentials belong in
bridge configuration and ignored environment files.

## Text API

POST /api/voice/turn accepts:

    {"text":"What jobs are running?","source":"iphone","session_id":"optional-session"}

source is ha, iphone or dashboard. Text is limited to 4,000 characters, session
identifiers to 128. The response contains speech and, when queued, job_id. A gated operation returns
needs_confirmation, confirm_token, confirm_expires_at and session_id.
GET /api/jobs/:id returns status, summary, the last 60 output lines, worker,
workspace path and Claude cost. Both APIs require the dedicated
Authorization: Bearer credential from SANDY_VOICE_TOKEN. Dashboard cookies,
ordinary login tokens and API keys do not authenticate them. An unset voice
token disables these endpoints. Caddy forwards both paths to the API.

SANDY_VOICE_ROUTER_MODEL supplies the initial model (default claude-haiku).
The developer settings can persist another enabled model alias. Routing uses the
existing registry, LiteLLM client and usage accounting. A model marked local
requires local-only routing and cannot silently fall back to a cloud provider. Complete running-task
questions reuse Sandy's database status helper. Other turns use validated JSON
with answer, job, action or clarify intent. Invalid output asks for clarification.

## CLI jobs

SANDY_VOICE_JOBS_ENABLED enables a dedicated BullMQ queue using the existing
Redis connection, task records, Postgres logs and authenticated WebSocket.
The API owns the queue worker; no host daemon is installed. Each job launches
one temporary Docker container next to the SandCastles stack.

The target must match an existing project's name or slug. Jobs snapshot current
project files into WORKSPACE_DIR/voice-jobs/<job-id>, including uncommitted edits.
They omit git metadata, dependency/build directories and common credential files,
reject symlinks, and stop at 5,000 entries or 50 MiB. Only that snapshot is mounted
into the job container. Changes remain there for review; there is no automatic
merge, source-project write-back, commit, push or deployment.

Codex is the default. Explicit worker requests take precedence over the optional
SANDY_VOICE_PROJECT_WORKERS JSON map of project slugs to codex or claude.

The pinned official CLIs run without an interactive terminal:

- Codex: codex exec --json, workspace-write sandbox, approval policy never,
  generated-command network access disabled and user configuration ignored.
- Claude: claude -p with streaming JSON, restricted file tools, no MCP servers,
  no customizations, no permission prompts and a per-run dollar cap. At this
  checkpoint Claude can read and edit code but cannot run shell commands.

The Codex container uses the bundled seccomp profile to permit nested sandbox
namespaces and disables Docker's outer AppArmor profile for that container.
Codex's own Bubblewrap sandbox enforces its workspace and network limits.
Both workers run as an unprivileged user, with a read-only container root,
dropped capabilities and no Docker socket or API environment credentials.
Memory/CPU/PID limits are requested from Docker; enforcement depends on the
host's cgroup delegation. The wall-clock timeout kills the job container.

All voice jobs have Once trust. Existing project denial rules and hard limits
still apply. Medium/high-risk, destructive and external requests require the
confirmation flow below. Tier 3 hard limits require the existing stronger
approval mechanism and remain blocked by voice confirmation alone.

Defaults: two concurrent jobs, 30-minute timeout. Configure
SANDY_VOICE_JOB_CONCURRENCY and SANDY_VOICE_JOB_TIMEOUT_SECONDS.
Interrupted jobs fail and retain their workspace/logs; they are never retried
automatically. Pending jobs survive API restarts. A queued Claude reservation
expires if it crosses into a new UTC billing month.

## Normal CLI sign-in and billing

Each CLI keeps its own normal sign-in in a persistent Docker volume:
SANDY_CODEX_AUTH_VOLUME and SANDY_CLAUDE_AUTH_VOLUME. The launcher never extracts
or copies OAuth/session tokens, and never passes them to another client.
Sign in inside SandCastles; a host CLI login does not populate these volumes.

    docker volume create sandcastles-voice-codex
    docker volume create sandcastles-voice-claude
    docker run --rm --user root -v sandcastles-voice-codex:/auth-codex -v sandcastles-voice-claude:/auth-claude sandcastles-voice-worker:local sh -c 'chown 1000:1000 /auth-codex /auth-claude; chmod 700 /auth-codex /auth-claude'
    docker run --rm -it -v sandcastles-voice-codex:/home/node sandcastles-voice-worker:local codex login --device-auth
    docker run --rm -it -v sandcastles-voice-claude:/home/node sandcastles-voice-worker:local claude auth login --console

These terminal commands are only for normal sign-in. Coding jobs never use a
PTY or an interactive session. Codex uses ChatGPT login. Claude Console login
uses the selected account's API billing/credit; the launcher does not infer an
account credit balance from a subscription login.

Claude remains disabled while SANDY_CLAUDE_MONTHLY_LIMIT_USD is zero.
SANDY_CLAUDE_JOB_LIMIT_USD defaults to 1. Set SANDY_CLAUDE_WARN_USD, or leave it
zero to warn at 80% of the monthly cap. Reservations use a Postgres transaction
lock so concurrent jobs cannot each reserve the same balance. The CLI receives
the reserved maximum through --max-budget-usd. Final total_cost_usd and usage
are persisted per job and in the existing dashboard cost ledger. A run with
missing final usage blocks further Claude work until its accounting is reviewed.
The limit covers jobs launched here; it does not include unrelated CLI/API usage.
Provider charges are reported by the CLI, not independently measured here.

## Verification and deployment

Run npm run test:voice-orchestrator in services/api. It builds the API and checks
HTTP auth/validation, structured output, dispatch guards, isolated snapshots,
worker selection and CLI output parsing. The explicit voice-budget.integration
check requires an empty voice-job ledger, jobs disabled in its process, a
0.03 monthly cap and a 0.02 per-job cap; it checks concurrent reservations,
cost deduplication and unknown-usage blocking, then removes its fixtures.

Build from the live SandCastles checkout so existing local changes are included.
If BuildKit is unavailable (for example in nested containers), use the classic builder:

    DOCKER_BUILDKIT=0 docker compose --profile voice-cli build sandcastles-voice-worker sandcastles-api

Apply migrations 173 and 174 using the existing migration runner after reviewing any
other pending migrations. Then:

    docker compose up -d --no-deps sandcastles-api
    docker compose exec -T sandcastles-caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
    docker compose exec -T sandcastles-caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile

The API keeps its restart policy .
The CLI login volumes, job files, Postgres records and Redis queue persist.

Set SANDCASTLES_URL to the HTTPS service URL and SANDY_VOICE_TOKEN in your shell.
This smoke check keeps the bearer credential out of curl's process arguments:

    printf 'Authorization: Bearer %s\n' "$SANDY_VOICE_TOKEN" |
      curl --fail-with-body --header @- --header 'Content-Type: application/json' \
      --data '{"text":"What jobs are running?","source":"iphone"}' \
      "$SANDCASTLES_URL/api/voice/turn"

For a worker smoke test, use an existing throwaway project and request a README.
Poll the returned job_id with GET /api/jobs/:id. Verify its snapshot contains the
new file and its source project is unchanged. Repeat with an explicit Claude
request only after configuring its sign-in and spending limit.

## Confirmation and auditing

POST /api/voice/confirm uses the same dedicated voice bearer and accepts only:

    {"confirm_token":"TOKEN_FROM_TURN","approve":true,"source":"dashboard","session_id":"SESSION_FROM_TURN"}

Confirmations expire after 60 seconds and bind the original request, validated
decision, selected project/worker or provider action, source, and session. Only a
SHA-256 hash of the unguessable token is stored. PostgreSQL atomically consumes
it before execution; a replay, expiry, or mismatched source/session returns 409.
Decline consumes the token without executing anything. An ordinary new turn
supersedes pending approval in the same source/session.

Exact spoken "yes, confirm" or "no, cancel" uses the pending approval in that
same source/session without calling a model. If the original turn omitted a
session, the returned generated session must be used for confirmation.
Approval grants only that captured operation; it creates no standing trust rule.
Permission checks, enabled-worker settings and spending caps are checked again
before execution. Approved coding jobs preserve their chosen project path and
worker. Changes still remain in an isolated workspace for review.

Requests, structured decisions, confirmations and action/job outcomes are
recorded in PostgreSQL voice_audit. Audit fields redact common credentials.
Raw confirmation tokens never appear in audit or developer status. Database
failure before durable approval/execution records fails closed.

## Generic action provider

Set SANDY_ACTION_PROVIDER_URL and a distinct SANDY_ACTION_PROVIDER_TOKEN in
private runtime configuration. Part A contains no personal machine names,
addresses, hardware identifiers or action implementations. The provider exposes:

- GET /actions: {"actions":[{"name":"example_action","description":"Example",
  "read_only":false,"requires_confirmation":true,"args_schema":{"type":"object",
  "properties":{},"required":[],"additionalProperties":false}}]}
- POST /actions/run: {"name":"example_action","args":{},"request_id":"UUID"}
- GET /actions/UUID: inspect the same operation.

Run/status responses contain action_id (the same UUID), status (pending,
completed or failed), and speech. The provider must persist request_id
deduplication. Names, primitive argument schemas, values and response IDs are
strictly validated. Only actions explicitly marked read_only with
requires_confirmation false can bypass ordinary confirmation; text risk and
existing trust rules still apply. The manifest is checked again on confirmation,
and a changed manifest requires a fresh request.

A manifest may also provide utterances: an array of at most 20 exact phrases
(up to 200 characters each). Registered phrases normalize case, punctuation and
spacing before an exact match; substring or compound-command matches are not
accepted. Matching runs before any language-model call, so an external machine
can be woken while its model server is offline. Phrase matches still use the
same executor, confirmation, trust and audit flow. Ambiguous matches or actions
with required arguments ask for clarification. Personal phrases belong only in
the private provider manifest.

Each external action receives exactly one POST. An ambiguous timeout returns an
inspectable job ID; subsequent checks only GET status and never resend the
action. GET /api/jobs/:id also covers provider actions with worker "action".
The provider URL is server configuration, never user input, and redirects are
rejected. Private providers should additionally restrict ingress.

## Scoped developer controls

SANDY_CONTROL_TOKEN must be distinct from SANDY_VOICE_TOKEN. Developer routes
accept only that dedicated bearer; normal voice access cannot change settings.

- GET /api/voice/developer/status reports settings, registered models, projects,
  measured queue counts, worker authentication, costs, recent jobs/events,
  pending/recent approvals, and redacted audit summaries (last 50).
- POST /api/voice/developer/settings accepts router_model, jobs_enabled,
  job_timeout_seconds (10–7200), and job_concurrency (1–8). It cannot increase
  Claude spending limits. Model aliases must exist and be enabled.
- POST /api/voice/developer/queue accepts {"paused":true} or false. Pausing holds
  waiting jobs and lets active work finish.

Settings persist in the existing user preferences row without replacing sibling
preferences. Model, new-job enabled/timeout settings and worker concurrency are
read at runtime. Queue counts include paused jobs. Unavailable status sections
are identified explicitly rather than presented as successful zero counts.

The focused test command includes confirmation HTTP/execution, action provider,
developer controls and worker tests. The real PostgreSQL confirmation test uses
SANDY_CONFIRMATION_TEST_DATABASE_URL when explicitly supplied, creates a unique
temporary schema, checks concurrent single-use/expiry/session behavior, and
drops only that test schema. It never invokes a real action provider or model.

CLI references: [Codex non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode)
and [Claude programmatic mode](https://code.claude.com/docs/en/headless).
