# SandCastles Developer Guide

## 1. Prerequisites

- A Linux host with Docker and Docker Compose
- Node.js 22 and Git

Run every command below from the repository root unless it says otherwise.

## 2. Project Structure

```
sandcastles-public/
  docker-compose.yml          # 5 services
  .env                        # Secrets (not in git)
  .env.example                # Template
  skills/                     # YAML skill definitions (synced to DB)
  config/
    litellm/config.yaml       # LLM model routing
    caddy/Caddyfile           # HTTPS reverse proxy
    google/                   # Service account credentials
  scripts/
    init-db.sql               # Initial schema
    migrate-*.sql             # Numbered migrations (001-014)
  services/
    api/
      Dockerfile
      src/
        index.ts              # Entry point, BullMQ worker, route mounting
        lib/                  # Business logic
          auth.ts             # JWT, rate limiting
          llm.ts              # LiteLLM client with tool-calling loop
          router.ts           # Routing engine with experiment integration
          orchestrator.ts     # DAG planning via Claude Opus
          executor.ts         # Subtask execution with tool calls
          backup.ts           # pg_dump via dockerode
          queue.ts            # BullMQ queue + worker
          observability/      # Logger, metrics, trace, failure analyzer, reporter
          autoskill/          # Pattern detector, generator, tester, approver
          experiments/        # A/B testing engine
          memory/             # Facts, core memory, summarizer
          tools/              # Tool registry + handlers
        routes/               # Express route files (18 files)
        types/                # TypeScript interfaces
    dashboard/
      src/
        pages/                # 18 React pages
        components/           # Layout, SubtaskGraph, TraceTimeline, etc.
        lib/                  # API client, auth hooks
  cli/
    src/
      client.ts               # HTTP client methods
      sandcastles.ts           # Commander CLI commands
  docs/
    architecture/             # As-built architecture doc
    security.md               # Security review
    performance.md            # Performance assessment
```

## 3. How to Add a New Tool

1. **Create the handler** in `services/api/src/lib/tools/`:

```typescript
// services/api/src/lib/tools/my-tool.ts
export async function myTool(input: { param: string }): Promise<{ success: boolean; result: string; error?: string }> {
  // Implementation
  return { success: true, result: "output" };
}
```

2. **Register in the tool registry** (`services/api/src/lib/tools/registry.ts`):

Add to `TOOL_DEFINITIONS`:
```typescript
my_tool: {
  type: "function",
  function: {
    name: "my_tool",
    description: "What this tool does",
    parameters: { type: "object", properties: { param: { type: "string" } }, required: ["param"] },
  },
},
```

Add to `dispatchTool()` switch:
```typescript
case "my_tool":
  return myTool(input as { param: string });
```

3. **Add DB migration** (next number, e.g., `scripts/migrate-015-my-tool.sql`):

```sql
INSERT INTO tools (name, description, enabled) VALUES ('my_tool', 'What it does', true) ON CONFLICT (name) DO NOTHING;
INSERT INTO tool_permissions (tool_id, assistant_id, allowed)
  SELECT t.id, a.id, true FROM tools t, assistants a WHERE t.name = 'my_tool' AND a.slug = 'coder'
  ON CONFLICT DO NOTHING;
```

4. **Run migration and rebuild:**

```bash
docker compose exec -T sandcastles-postgres psql -U sandcastles -d sandcastles -f /dev/stdin < scripts/migrate-015-my-tool.sql
(cd services/api && npm run build)
docker compose up -d --build sandcastles-api
```

## 4. How to Add a New Assistant

Create a migration file:

```sql
INSERT INTO assistants (name, slug, description, model, system_prompt, temperature, max_tokens, is_default, routing_tier)
VALUES (
  'Analyst',
  'analyst',
  'Data analysis and visualization',
  'claude-sonnet',
  'You are a data analyst. Analyze data, create visualizations, and provide insights.',
  0.4,
  8192,
  false,
  'balanced'
) ON CONFLICT (slug) DO NOTHING;
```

Run migration, then rebuild the API.

## 5. How to Add a New Skill

Create a YAML file in `skills/`:

```yaml
# skills/my-skill.yaml
name: My Skill
slug: my-skill
description: One sentence description
category: code
model_tier: any
required_tools: []
instructions: |
  Step-by-step instructions for the assistant.
examples:
  - input: Example input
    output: Example output
```

Rebuild the API - `syncSkills()` runs on startup and picks up new YAML files:

```bash
docker compose restart sandcastles-api
```

## 6. How to Add a New Dashboard Page

1. Create the page component (`services/dashboard/src/pages/MyPage.tsx`)
2. Import in `App.tsx` and add a `<Route path="/mypage" element={<MyPage />} />`
3. Add to the sidebar in `components/Layout.tsx` (import icon from lucide-react, add to `navItems`)
4. Build:

```bash
(cd services/dashboard && npx vite build)
```

Caddy serves the built `dist/` directory - no restart needed.

## 7. How to Run Migrations

Migrations are numbered SQL files in `scripts/`. Run them against PostgreSQL:

```bash
docker compose exec -T sandcastles-postgres psql -U sandcastles -d sandcastles -f /dev/stdin < scripts/migrate-NNN-description.sql
```

All migrations are idempotent (`IF NOT EXISTS`, `ON CONFLICT DO NOTHING`). Safe to re-run.

## 8. How to Rebuild

### API server

```bash
(cd services/api && npm run build)
docker compose up -d --build sandcastles-api
```

### Dashboard

```bash
(cd services/dashboard && npx vite build)
```

### CLI

```bash
npm run build
```

### Full stack restart

```bash
docker compose down && docker compose up -d
```

## 9. How to Test

### Health check

```bash
curl -sk https://localhost/health
```

### Login

```bash
TOKEN=$(curl -sk -X POST https://localhost/v1/auth/login -H "Content-Type: application/json" -d '{"pin":"YOUR_PIN"}' | python3 -c "import sys,json; print(json.load(sys.stdin)['token'])")
```

### Chat

```bash
curl -sk -X POST https://localhost/v1/chat \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"message":"Hello"}'
```

### Submit orchestrated task

```bash
curl -sk -X POST https://localhost/v1/tasks \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"message":"Research and summarize the latest trends in AI agents"}'
```

### CLI

```bash
sandcastles status
sandcastles ask "What time is it?"
sandcastles task run "Write a Python script that..."
sandcastles logs --level error
sandcastles metrics week
```
