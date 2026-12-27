<div align="center">

# SandCastles

SandCastles is a self-hosted AI harness. Route work to local or cloud models, give agents tools and memory, and review what they do.

**[Explore the interactive demo](https://kylebuildsai.github.io/sandcastles-public/#tour/evolution)** &nbsp; | &nbsp; **[Quick start](#quick-start)** &nbsp; | &nbsp; [Website](https://kylebuildsai.github.io/sandcastles-public/)

[![Docker Compose](https://img.shields.io/badge/Docker-Compose-2496ED?style=flat-square&logo=docker&logoColor=white)](https://docs.docker.com/compose/)
[![Node.js 22](https://img.shields.io/badge/Node.js-22-5FA04E?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-20232A?style=flat-square&logo=react&logoColor=61DAFB)](https://react.dev/)

[![Open the SandCastles demo on the Evolution dashboard](docs/images/demo.webp)](https://kylebuildsai.github.io/sandcastles-public/#tour/evolution)

</div>

## Follow a change from request to review

Explore 55 pages with sample projects, conversations, and costs. The demo is read-only. You can browse without signing in, and nothing you click will run an agent or send a message.

1. In **[Chat](https://kylebuildsai.github.io/sandcastles-public/#tour/chat)**, read the request to export only the rows that match the current filters.
2. In **[Multi-Agents](https://kylebuildsai.github.io/sandcastles-public/#tour/multi-agents)**, follow the team as it plans, builds, and checks the change.
3. In **[Code](https://kylebuildsai.github.io/sandcastles-public/#tour/code)**, review the diff and check which rows make it into the CSV.
4. In **[Trace](https://kylebuildsai.github.io/sandcastles-public/#tour/trace)**, expand a step to inspect its tool calls, timing, and cost.

The tour covers the public dashboard, including optional Voice, and previews [Atlas](https://kylebuildsai.github.io/sandcastles-public/#tour/atlas), [Trace](https://kylebuildsai.github.io/sandcastles-public/#tour/trace), [Ideas](https://kylebuildsai.github.io/sandcastles-public/#tour/ideas), and [Vault](https://kylebuildsai.github.io/sandcastles-public/#tour/vault). These previews go beyond the current public release.

## What you can do on your own server

Choose a model for each job, give an agent access to the tools it needs, and inspect the result in the same dashboard. SandCastles runs on Docker Compose and supports hosted providers and local model endpoints.

| Task | Where to look |
| --- | --- |
| Choose which models handle each task | [Models](https://kylebuildsai.github.io/sandcastles-public/#tour/models), [Routing](https://kylebuildsai.github.io/sandcastles-public/#tour/routing) |
| Control what agents can use and remember | [Tools](https://kylebuildsai.github.io/sandcastles-public/#tour/tools), [Memory](https://kylebuildsai.github.io/sandcastles-public/#tour/memory), [Trust](https://kylebuildsai.github.io/sandcastles-public/#tour/trust) |
| Give a team a goal and review its work | [Multi-Agents](https://kylebuildsai.github.io/sandcastles-public/#tour/multi-agents), [Work](https://kylebuildsai.github.io/sandcastles-public/#tour/work), [Code](https://kylebuildsai.github.io/sandcastles-public/#tour/code) |
| Research a question or compare sources | [Deep Thought](https://kylebuildsai.github.io/sandcastles-public/#tour/deep-thought), [Deep Research](https://kylebuildsai.github.io/sandcastles-public/#tour/deep-research), [Library](https://kylebuildsai.github.io/sandcastles-public/#tour/library) |
| Automate recurring work | [Workflows](https://kylebuildsai.github.io/sandcastles-public/#tour/workflows), [Loops](https://kylebuildsai.github.io/sandcastles-public/#tour/loops), [Scheduled Tasks](https://kylebuildsai.github.io/sandcastles-public/#tour/schedules) |
| Check usage, spending, and errors | [Cost](https://kylebuildsai.github.io/sandcastles-public/#tour/cost), [Observability](https://kylebuildsai.github.io/sandcastles-public/#tour/observability), [Alerts](https://kylebuildsai.github.io/sandcastles-public/#tour/alerts) |

The demo's searchable model registry is a snapshot. The models available on your server depend on your provider accounts and local endpoints.

[Feature tour](#feature-tour) | [Architecture](#architecture) | [Configuration](#configuration) | [Troubleshooting](#troubleshooting)

## Quick start

Use a private Linux host with Docker Compose, Git, Node.js 22, and npm. The default model configuration uses an Anthropic API key. This is a reference deployment and may require changes for your host.

### 1. Configure the stack

```bash
git clone https://github.com/KyleBuildsAI/sandcastles-public.git
cd sandcastles-public
cp .env.example .env
```

Edit `.env` before starting the services. Set `ANTHROPIC_API_KEY` and generate separate random values for `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `JWT_SECRET`, and `SEARXNG_SECRET`. Use `openssl rand -hex 32` for each. For `LITELLM_MASTER_KEY`, prefix a fresh random value with `sk-`. Review [configuration](#configuration) and [security](#security-posture) before continuing.

### 2. Build and start

```bash
(cd services/dashboard && npm ci && npx vite build)
(cd cli && npm ci && npm run build)
docker compose config --quiet
docker compose up -d --build
docker compose ps -a
docker compose logs --tail=100 sandcastles-migrate sandcastles-api
```

### 3. Set the first password

Caddy serves the dashboard at `https://<your-host>/` using its internal certificate authority. Configure your client to trust that CA before sending credentials.

On a fresh installation, send a JSON object with a `password` field to `POST /v1/auth/setup-password` on that host. The [authentication route](services/api/src/routes/auth.ts) defines the setup requirements. Then open the dashboard and sign in with that password.

## Feature tour

### Multi-Agents

Set a goal and a time budget. The task view tracks planning, implementation, review, and any revisions so you can see where work stalled or why a reviewer sent it back.

![Multi-Agents task stages and run details](docs/images/multi-agents.png)

### Code

Browse the project tree alongside the coding assistant. Review individual additions and deletions in the diff, then compare the result with the original request.

![Code workbench with project files and a diff](docs/images/code.png)

### Deep Thought

Give a question a minimum thinking time. Inspect the research and review rounds that lead to the final answer.

![Deep Thought deliberation](docs/images/deep-thought.png)

### Evolution

Track the System Score, changes in capabilities, and efficiency over time. The dashboard also surfaces improvement suggestions from the background analysis of failures and operating metrics.

## Architecture

Caddy serves the React dashboard and forwards API requests to the Node.js service. The API coordinates tools, model calls, and background jobs.

```text
Browser -> Caddy -> Dashboard (React, Vite, Tailwind)
              |
              +--> API (Node.js, TypeScript, Express, WebSockets)
                    |-- PostgreSQL + pgvector   storage and retrieval
                    |-- Redis + BullMQ          background jobs
                    |-- LiteLLM                 model routing
                    |-- SearXNG                 web search
                    +-- Docker                 code execution
```

The dashboard uses TanStack Query, React Router, xterm.js for the terminal, React Flow for workflows, and Excalidraw for drawing. The API uses Drizzle and `pg` for PostgreSQL, Zod for validation, `node-pty` for terminal sessions, and `dockerode` for Docker operations.

See the [architecture notes](docs/architecture/), [developer guide](docs/developer-guide.md), and [operations runbook](docs/runbook.md).

## Configuration

Use [`.env.example`](.env.example) as the template. The [Compose file](docker-compose.yml) shows which services receive each setting.

| Variable | Purpose |
| --- | --- |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Database credentials and name |
| `REDIS_PASSWORD` | Job queue password |
| `LITELLM_MASTER_KEY` | Shared key for the API and model router |
| `JWT_SECRET` | Session signing secret |
| `SEARXNG_SECRET` | Required secret for web search |
| `ANTHROPIC_API_KEY` | Claude access for the default setup |
| `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GOOGLE_API_KEY`, `DEEPSEEK_API_KEY` | Additional model providers |
| `LM_STUDIO_BASE_URL` | Local LM Studio endpoint |

For Telegram, set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_USER`. For email, calendar, and web push, see the `GMAIL_*`, `GOOGLE_*`, and `VAPID_*` settings. The daily and monthly cost alert thresholds are `COST_ALERT_DAILY` and `COST_ALERT_MONTHLY`.

## Security posture

- Keep the dashboard and API on a trusted private network. Set the admin password before allowing other clients to connect.
- Review the [Compose mounts and exposed ports](docker-compose.yml) before launch. The terminal and coding tools can execute commands and change files.
- Keep `.env` private. Rotate exposed keys and avoid including credentials in logs, screenshots, or bug reports.
- Review the data you send to hosted providers, search services, and connected channels. Self-hosting the dashboard still allows outbound requests.

See the [security notes](docs/security.md) for more detail.

## Project layout

```
sandcastles-public/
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

## Troubleshooting

<details>
<summary><b>The API keeps restarting</b></summary>

Run `docker compose logs --tail=100 sandcastles-api sandcastles-migrate`. Check `JWT_SECRET`, the database and Redis credentials, and whether migrations completed. Use `docker compose ps -a` to include services that have exited.
</details>

<details>
<summary><b>Sign-in reports that no credential is configured</b></summary>

On a fresh installation, follow [the password setup step](#quick-start). If a password or legacy PIN already exists, the API requires the current credential before changing it.
</details>

<details>
<summary><b>A model returns 401</b></summary>

Check that the selected model uses the expected provider and that its key in `.env` is valid. Check that the API and LiteLLM share the same `LITELLM_MASTER_KEY`. After changing the environment, run `docker compose up -d sandcastles-litellm sandcastles-api` so Compose can recreate affected services.
</details>

<details>
<summary><b>Search returns no results</b></summary>

Confirm `SEARXNG_SECRET` is set, then check `docker compose ps` and `docker compose logs --tail=100 sandcastles-searxng`. For research tools using Brave or Firecrawl, check the corresponding provider key.
</details>

<details>
<summary><b>Changes to code do not show up</b></summary>

Rebuild the dashboard with `(cd services/dashboard && npx vite build)`. For backend changes, run `docker compose up -d --build sandcastles-api` to rebuild the API image.
</details>

<details>
<summary><b>PostgreSQL or Redis fails to start</b></summary>

Run `docker compose logs --tail=100 sandcastles-postgres sandcastles-redis`. Check the credentials used when you first initialized the services. Changing `.env` alone does not change the password in an existing PostgreSQL database. Back up your data before attempting repairs.
</details>

## Contributing

[Open an issue](https://github.com/KyleBuildsAI/sandcastles-public/issues) with steps to reproduce the problem, your environment, and relevant logs with secrets removed. For pull requests, keep the change focused, use the existing conventional commit style, and include the [checks you ran](TESTING.md).

## License

This repository has no declared license. [Open an issue](https://github.com/KyleBuildsAI/sandcastles-public/issues) to ask about reuse.
