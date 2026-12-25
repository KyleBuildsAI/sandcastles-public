import { Layers, Server, Database, Cpu, Search, Sparkles, Boxes, ShieldCheck, KeyRound, Plug, type LucideIcon } from "../lucide"

type Icon = LucideIcon

// The stack is described from the actual docker-compose services + package
// dependencies, grouped for readability. Keep in sync if the stack changes.
const STACK: Array<{ icon: Icon; group: string; items: string }> = [
  { icon: Layers, group: "Frontend", items: "React 19, Vite, TypeScript, Tailwind CSS, TanStack Query, React Router, xterm.js terminal, Excalidraw drawing canvas, React Flow node graphs, and pdf.js / mammoth / docx-preview / SheetJS document previews" },
  { icon: Server, group: "Backend", items: "Node.js, Express, TypeScript, WebSockets, BullMQ background workers, JWT + PIN auth" },
  { icon: Database, group: "Data", items: "PostgreSQL 17 with pgvector for embeddings, Redis 7 for cache and job queues" },
  { icon: Cpu, group: "AI & models", items: "LiteLLM model gateway routing to Anthropic, OpenAI, Google, xAI, DeepSeek, Groq and OpenRouter" },
  { icon: Search, group: "Search & scraping", items: "SearXNG private meta-search (Google/Bing/DuckDuckGo), FireCrawl for LLM-ready page extraction" },
  { icon: Sparkles, group: "Voice", items: "ElevenLabs text-to-speech, plus realtime speech via OpenAI Realtime, Google Gemini Live, and xAI Grok" },
  { icon: Plug, group: "Integrations", items: "Telegram and Discord bots, Google Calendar and Gmail, and Model Context Protocol (MCP) servers" },
  { icon: Boxes, group: "Infrastructure", items: "Docker Compose behind a Caddy reverse proxy with TLS, self-hosted on your own server" },
]

export function TechStackSection() {
  return (
    <section className="rounded-2xl border border-sc-border bg-sc-bg-raised p-5">
      <h2 className="text-sm font-semibold text-white mb-1 flex items-center gap-2"><Boxes size={16} /> Tech Stack</h2>
      <p className="text-xs text-sc-dim mb-4">Everything SandCastles is built on. All of it runs on your own hardware.</p>
      <div className="space-y-3">
        {STACK.map((s) => (
          <div key={s.group} className="flex gap-3">
            <div className="shrink-0 w-8 h-8 rounded-lg bg-sc-elevated border border-sc-border flex items-center justify-center text-sc-accent">
              <s.icon size={15} />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-medium text-white">{s.group}</div>
              <div className="text-xs text-sc-muted leading-relaxed">{s.items}</div>
            </div>
          </div>
        ))}
      </div>
    </section>
  )
}

export function SecurityPrivacySection() {
  const points: Array<{ icon: Icon; title: string; body: string }> = [
    {
      icon: Server,
      title: "Self-hosted by design",
      body: "SandCastles runs entirely on your own server. Your chats, files, memory, projects, and settings live in your Postgres database, not in a third-party cloud.",
    },
    {
      icon: KeyRound,
      title: "Your secrets stay on your box",
      body: "API keys, passwords, and tokens are stored on your server and used only to authenticate outbound calls. They are never put into prompts or sent to a model provider as content.",
    },
  ]
  return (
    <section className="rounded-2xl border border-sc-border bg-sc-bg-raised p-5">
      <h2 className="text-sm font-semibold text-white mb-1 flex items-center gap-2"><ShieldCheck size={16} className="text-emerald-400" /> Security &amp; Privacy</h2>
      <p className="text-xs text-sc-dim mb-4">How your data is kept private and protected.</p>
      <div className="space-y-3.5">
        {points.map((p) => (
          <div key={p.title} className="flex gap-3">
            <div className="shrink-0 w-8 h-8 rounded-lg bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-center text-emerald-400">
              <p.icon size={15} />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-medium text-white">{p.title}</div>
              <div className="text-xs text-sc-muted leading-relaxed">{p.body}</div>
            </div>
          </div>
        ))}
      </div>
      <p className="text-[11px] text-sc-dim mt-4 pt-3 border-t border-sc-border leading-relaxed">
        You stay in control: manage keys under Model APIs, review what is remembered on the Memory page, and use
        Temporary chat for messages you do not want saved.
      </p>
    </section>
  )
}
