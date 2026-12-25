# SandCastles Application Architecture

![SandCastles application architecture](./sandcastles-architecture.png)

## Mermaid Source

```mermaid
flowchart TB
  subgraph Clients["Clients"]
    Dashboard["Web Dashboard<br/>React + TypeScript + Vite"]
    CLI["CLI<br/>Node.js + TypeScript + Commander"]
    Telegram["Telegram Bot"]
  end

  subgraph Edge["Edge"]
    Caddy["Caddy HTTPS Reverse Proxy<br/>Serves dashboard + proxies API"]
  end

  subgraph API["API Layer"]
    Express["API Server<br/>Node.js + Express + TypeScript"]
    WS["WebSocket Server"]
    Worker["BullMQ Worker"]
  end

  subgraph Data["Core Data and Queue"]
    Postgres["PostgreSQL + pgvector<br/>tasks, messages, assistants, skills,<br/>routing, cost, memory, experiments,<br/>agents, workflows"]
    Redis["Redis + BullMQ<br/>async jobs and queue"]
    LiteLLM["LiteLLM Gateway<br/>model routing"]
  end

  subgraph Providers["Model Providers"]
    Anthropic["Anthropic"]
    OpenAI["OpenAI"]
    GoogleAI["Google"]
  end

  subgraph Tools["Tools and Integrations"]
    Docker["Docker Sandbox<br/>code_execute + backups"]
    Filesystem["Filesystem Workspace<br/>/workspace, /app/projects,<br/>/app/skills, /workspace/avatars"]
    Calendar["Google Calendar<br/>service account"]
    Gmail["Gmail<br/>IMAP/SMTP"]
    Push["Web Push"]
    MCP["MCP Registry"]
  end

  Dashboard --> Caddy --> Express
  CLI --> Express
  Telegram <--> Express

  Express --> Postgres
  Express --> Redis
  Express --> LiteLLM
  Express --> WS
  Express --> Push

  Express --> Redis
  Redis --> Worker
  Worker --> Postgres
  Worker --> LiteLLM
  Worker --> Docker
  Worker --> Filesystem
  Worker --> Calendar
  Worker --> Gmail
  Worker --> MCP

  LiteLLM --> Anthropic
  LiteLLM --> OpenAI
  LiteLLM --> GoogleAI

  WS --> Dashboard
  Push --> Dashboard
```
