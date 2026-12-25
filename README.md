<div align="center">

# SandCastles

### A self-hosted, self-improving AI platform where you direct teams of agents to plan and build software.

One private box. Every model. Agents that plan, build, verify, and get better over time, all behind a dashboard you own.

<br>

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-20232A?style=flat-square&logo=react&logoColor=61DAFB)](https://react.dev/)
[![Node.js](https://img.shields.io/badge/Node.js-22-5FA04E?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?style=flat-square&logo=docker&logoColor=white)](https://docs.docker.com/compose/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-pgvector-4169E1?style=flat-square&logo=postgresql&logoColor=white)](https://github.com/pgvector/pgvector)
[![Self-hosted](https://img.shields.io/badge/Self--hosted-100%25-3cc0ad?style=flat-square)](#)

[![Stars](https://img.shields.io/github/stars/KyleBuildsAI/sandcastles-public?style=flat-square&logo=github&color=f0b43c)](https://github.com/KyleBuildsAI/sandcastles-public/stargazers)
[![Last commit](https://img.shields.io/github/last-commit/KyleBuildsAI/sandcastles-public?style=flat-square&color=3cc0ad)](https://github.com/KyleBuildsAI/sandcastles-public/commits)
[![Issues](https://img.shields.io/github/issues/KyleBuildsAI/sandcastles-public?style=flat-square)](https://github.com/KyleBuildsAI/sandcastles-public/issues)

<br>

[Overview](#what-it-is) · [Features](#feature-tour) · [Architecture](#architecture) · [Quick start](#quick-start) · [Configuration](#configuration) · [Troubleshooting](#troubleshooting)

</div>

<br>

![SandCastles system score](docs/images/evolution.png)

<br>

## What it is

Most AI tools give you a chat box and stop there. SandCastles treats AI as something that does work for you over time, on hardware you control.

You describe what you want in plain language. A team of agents plans it, builds it with real tools, checks its own work, and hands back the result, and the platform quietly gets better at the job the more you use it. Nothing leaves your machine unless you connect an outside model or service yourself.

It runs as a small set of Docker containers behind one dashboard. Bring your own model keys (Anthropic, OpenAI, OpenRouter, Google, and more), or point it at local models. There is no SaaS tier, no per-seat billing, and no telemetry.

**Who it is for:** builders who want an always-on agent platform they fully own, with the observability, safety controls, and extensibility to actually trust it with real work.

> [!NOTE]
> SandCastles is a personal, self-hosted platform under active development. It is shared as a reference build rather than a turnkey product, so expect to get your hands dirty with Docker and environment configuration.

<br>

## Highlights

| | |
|---|---|
| **Multi-agent lifecycle** | Every task moves through five phases, plan, build, verify, revise, deliver, with a separate agent reviewing the work before you see it. |
| **Self-improving harness** | A background loop studies the system's own metrics and failures and files, or auto-applies, low-risk improvements on a schedule. |
| **Bring every model** | One router (LiteLLM) fronts Anthropic, OpenAI, OpenRouter, Google, xAI, and local models, with per-tier routing rules and live health checks. |
| **Scoped trust tiers** | Agents earn permissions; a per-assistant permission gate sits in front of every tool call, and sensitive actions stay behind approvals. |
| **Voice-first, planned** | Speak an idea, approve a plan hands-free, and call agents by name (in progress). |
| **Truly self-hosted** | Postgres, Redis, search, model router, and web server all run in your own Docker stack. Your data stays on your box. |

<br>

## Feature tour

### Mission control

The home overview answers "what needs me?" at a glance: spend against budget, active alerts, task status, live system health for both the host and every container, and per-service status, all in one screen.

### Multi-agent task lifecycle

Put a small team on one task. An orchestrator plans the work, a builder executes it with real tools, and a reviewer checks the result against your goal, sending it back for another pass if it falls short. You set the goal and a time budget; they collaborate until it is done.

![Multi-Agents lifecycle](docs/images/multi-agents.png)

### The self-improving harness

This is the heart of SandCastles. A background scan reads the system's own error logs, cost, model health, and operator feedback, then files improvement recommendations, or auto-applies the low-risk, whitelisted ones, on a schedule. Improvements are gated by risk tier and logged for audit.

![Meta-Harness self-improvement](docs/images/meta-harness.png)

### Proof it is getting better

The Evolution page turns "is this actually improving?" into numbers: a System Score over time, capabilities gained, knowledge accumulated, and efficiency trends, drawn as live charts.

![Evolution and System Score](docs/images/evolution.png)

### Vault: your keys, encrypted and testable

Every API key and token in one place, grouped by purpose, showing what depends on each, whether it is present, and whether it actually works. Secrets are encrypted at rest with AES-256-GCM; the raw value is never shown again, only a masked hint and the last test result.

![Vault secrets manager](docs/images/vault.png)

### Deep Thought

For the questions a quick answer never satisfies. It reasons in rounds, researching with tools as it goes, for at least the minimum time you choose, and keeps going until a referee agrees the answer has been earned, then writes one substantial piece worth reading.

![Deep Thought deliberation](docs/images/deep-thought.png)

### Embedded coding agent

Describe what you want built or fixed in normal language. An AI coding assistant works like a programmer would: it reads the project files, writes and edits code, runs it to check its work, and fixes its own mistakes, with every change shown as a red/green diff and a full file explorer alongside.

![Code workbench](docs/images/code.png)

### Ideas: the roadmap board

An in-app board for improving the platform itself. Proposals are ranked by vote, pinned to favorites, or archived, and the same ideas render as a tiered skill tree. Votes feed directly into the self-improvement scan, so ranking here steers what the platform works on next.

<table>
<tr>
<td width="50%"><img src="docs/images/ideas-board.png" alt="Ideas board"></td>
<td width="50%"><img src="docs/images/ideas-tree.png" alt="Ideas skill tree"></td>
</tr>
</table>

### And a lot more

Chat with tool use and folders · Deep Research (multi-agent reports) · Loops and Scheduled Tasks · visual Workflows · Widgets and Apps · Draw and Canvas · a full in-browser Terminal · Library with document previews · Curator (auto-filing) · Channels (Telegram, Discord, and more) · Headhunter · Memory and Knowledge · Model registry with routing and cost tracking · KAIROS monitoring · Wallet Guard · and an in-app Docs page covering all of it.

<br>

## Architecture

SandCastles is a Docker Compose stack. One API service does the heavy lifting; everything else is infrastructure it depends on.

```
                          +--------------------------+
      Browser  ------->    |   Caddy (TLS, reverse   |
      Telegram ------->    |   proxy, static serving)|
      Discord  ------->    +------------+-------------+
                                        |
                          +-------------v------------+
                          |   sandcastles-api        |   Node + TypeScript + Express
                          |   agents . workflows     |   BullMQ jobs . WebSockets
                          |   tools . harness . auth |   node-pty . dockerode
                          +--+--------+--------+------+
                             |        |        |
        +--------------------+        |        +--------------------+
        v                             v                             v
+---------------+          +------------------+         +------------------+
|  PostgreSQL   |          |      Redis       |         |     LiteLLM      |
|  + pgvector   |          |  (BullMQ queue)  |         |  model router    |
|  data + RAG   |          |                  |         |  every provider  |
+---------------+          +------------------+         +--------+---------+
                                                                 |
                                   +-----------------------------+-----------+
                                   v                             v           v
                             Anthropic / OpenAI / OpenRouter / Google / xAI / local
                                                                 |
                                                         +-------v--------+
                                                         |    SearXNG     |
                                                         |  private web   |
                                                         |    search      |
                                                         +----------------+
```

**Stack**

- **Backend:** Node 22 + TypeScript, Express, BullMQ (background jobs), WebSockets, `node-pty` (terminal), `dockerode` (sandboxed code execution), zod contracts, Drizzle + `pg`.
- **Frontend:** React + Vite + Tailwind, TanStack Query, React Router, xterm.js (terminal), React Flow (workflow graph), Excalidraw (draw), IBM Carbon icons.
- **Data:** PostgreSQL 17 with `pgvector` for embeddings and retrieval; Redis for the job queue.
- **Models:** LiteLLM as a single gateway in front of every provider, with a routing layer, health checks, and cost logging.
- **Search:** self-hosted SearXNG for private web search.
- **Edge:** Caddy for TLS and reverse proxy.

The full architecture write-up lives in [`docs/architecture/`](docs/architecture/), and every feature is documented in-app on the **Docs** page.

<br>

## Quick start

> [!IMPORTANT]
> **Prerequisites:** a Linux host with Docker and Docker Compose, roughly 8 GB of RAM to spare, and at least one model API key (Anthropic is the sensible default). SandCastles is developed against a self-hosted deployment; treat the steps below as a starting point, not a one-click installer.

```bash
# 1. Clone
git clone https://github.com/KyleBuildsAI/sandcastles-public.git
cd sandcastles-public

# 2. Configure your environment
cp .env.example .env
#    Edit .env: set strong POSTGRES_PASSWORD / REDIS_PASSWORD / LITELLM_MASTER_KEY,
#    a long random JWT_SECRET, SEARXNG_SECRET, and ANTHROPIC_API_KEY.

# 3. Build the dashboard and the CLI (Node 22)
(cd services/dashboard && npm ci && npx vite build)
(cd cli && npm ci && npm run build)

# 4. Bring up the stack (migrations run automatically)
docker compose up -d --build

# 5. Watch it come up
docker compose ps
docker compose logs -f sandcastles-api
```

Then open the dashboard (Caddy serves it over HTTPS) and set a password on first run when prompted. The certificate comes from Caddy's own local CA, so the browser warns until you trust it.

> [!TIP]
> Generate strong secrets quickly:
> ```bash
> openssl rand -base64 32   # use for JWT_SECRET, passwords, and the LiteLLM master key
> ```

<br>

## Configuration

Everything is driven by `.env`. The essentials:

| Variable | What it is |
|---|---|
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | Database credentials for the Postgres container. |
| `REDIS_PASSWORD` | Password for the Redis job queue. |
| `LITELLM_MASTER_KEY` | Master key the API uses to talk to the LiteLLM router. |
| `JWT_SECRET` | Signing secret for login sessions. Use a long random value. |
| `ANTHROPIC_API_KEY` | Claude models. The recommended first key. |
| `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GOOGLE_API_KEY`, `DEEPSEEK_API_KEY` | Optional additional providers. |

Optional integrations, all off unless configured: `TELEGRAM_BOT_TOKEN` + `TELEGRAM_ALLOWED_USER` (Telegram channel), `VAPID_*` (web push notifications), `GMAIL_*` and `GOOGLE_*` (email and calendar), and `COST_ALERT_DAILY` / `COST_ALERT_MONTHLY` (spend guardrails). See `.env.example` for the complete, commented list.

Once running, you can manage most provider keys from the **Vault** page in the dashboard rather than editing `.env` by hand.

> [!WARNING]
> **Never commit your `.env`.** It is gitignored by default. Rotate any key that is exposed, and keep `JWT_SECRET` and your database passwords out of screenshots and logs.

<br>

## Security posture

SandCastles is built for a trusted, self-hosted environment and defends the surfaces that matter:

- **Auth:** optional-PIN login with a per-IP lockout after repeated failures; JWT sessions pinned to HS256; a session-epoch kill switch to log out every device at once.
- **Tool safety:** every tool call passes a per-assistant permission gate; code execution runs in an ephemeral, network-isolated Docker container with CPU and memory caps; web fetches are protocol-allowlisted with private-range and SSRF protections.
- **Secrets:** encrypted at rest in the Vault (AES-256-GCM); never returned by the API; `.env` gitignored.
- **Data:** parameterized SQL throughout; path-traversal-safe file access; allowlisted CORS.

> [!CAUTION]
> The dashboard is intended for a trusted LAN or a private network you control. If you expose it more widely, enable required authentication (not just the optional PIN) and put it behind your own network controls. Review the security surface before opening it to the internet.

<br>

## Project layout

```
sandcastles/
|-- services/
|   |-- api/          # Node + TypeScript backend (agents, tools, harness, routes)
|   |   `-- src/
|   |       |-- routes/       # HTTP + WebSocket endpoints
|   |       |-- lib/          # agents, workflows, tools, harness, memory, auth
|   |       `-- contracts/    # zod schemas shared with the dashboard
|   `-- dashboard/    # React + Vite frontend (one page per feature)
|-- scripts/          # migrations (migrate-*.sql), tests, maintenance
|-- docs/             # architecture notes, developer guide, decisions
|-- config/           # LiteLLM and service config
`-- docker-compose.yml
```

<br>

## Troubleshooting

<details>
<summary><b>The API container keeps restarting</b></summary>

Check its logs first: `docker compose logs --tail=100 sandcastles-api`. The usual causes are a missing `JWT_SECRET`, a database that has not finished starting, or a newly added dependency. Make sure `POSTGRES_*` and `REDIS_PASSWORD` in `.env` match what the other containers came up with, then `docker compose up -d --force-recreate sandcastles-api`.
</details>

<details>
<summary><b>Login says the system is not configured</b></summary>

On a fresh install there is no PIN yet. The API returns a 503 until you set one; follow the first-run prompt in the dashboard (or the `POST /v1/config/pin` setup flow) to create it. This is intentional, it stops the box from being wide open before you have secured it.
</details>

<details>
<summary><b>Models fail or a provider returns 401</b></summary>

Open the **Vault** page and hit **Test** on the provider in question, it calls the real service and tells you exactly what came back. A 401 means the key is wrong or revoked. Remember that LiteLLM only reloads its model config on restart: `docker compose restart sandcastles-litellm`.
</details>

<details>
<summary><b>Web search returns nothing</b></summary>

SearXNG needs a moment after boot and occasionally rate-limits. Confirm the container is healthy (`docker compose ps`) and check `docker compose logs sandcastles-searxng`. Brave and Firecrawl keys (managed in Vault) power the richer research paths.
</details>

<details>
<summary><b>Changes to code do not show up</b></summary>

The dashboard is a Vite build served by Caddy, and the API bakes its compiled output into its image. A frontend change needs a dashboard rebuild; an API change needs its image rebuilt and the container recreated (`docker compose up -d --build sandcastles-api`). `docker compose restart` alone ships nothing new.
</details>

<details>
<summary><b>Postgres or Redis will not start</b></summary>

Almost always a credential mismatch after changing `.env`, or a stale volume. Confirm the values, and if you deliberately changed a password, recreate the affected volume (this wipes its data): `docker compose down && docker volume rm <project>_sandcastles-postgres-data && docker compose up -d`.
</details>

<br>

## Roadmap

Development is planned in the open on the in-app **Ideas** board. Near-term categories in flight include a unified decision **Inbox**, **Knowledge** collections (retrieval-augmented answers from your own documents), a host **Fleet** view, and a fuller voice-first interface. Vote-weighted ideas feed the self-improvement scan, so the roadmap is genuinely driven by what gets ranked.

<br>

## Star history

If SandCastles is useful or interesting to you, a star helps, and it lets you watch the project grow over time.

[![Star History Chart](https://api.star-history.com/svg?repos=KyleBuildsAI/sandcastles-public&type=Date)](https://star-history.com/#KyleBuildsAI/sandcastles-public&Date)

<br>

## Contributing

Issues and thoughtful pull requests are welcome. If you are opening a PR, keep changes focused, follow the existing conventional-commit style (`feat:`, `fix:`, `docs:`, ...), and describe how you verified the change.

<br>

## License

No license is currently declared, which means all rights are reserved by default. If you would like to use part of this project, please open an issue to ask.

<br>

<div align="center">

<sub>SandCastles, direct the tide.</sub>

</div>
