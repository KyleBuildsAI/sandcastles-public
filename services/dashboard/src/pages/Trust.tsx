/**
 * /trust - Trust & Permissions.
 *
 * Plain-language control surface for how much SandCastles' AI agents can do on
 * their own vs. what needs your OK. Explains the system, shows the built-in
 * "protected categories" (the high-stakes things that always need you), lets
 * you grant or revoke standing permissions, and shows an activity log.
 *
 * The rule engine (deny → ask → allow, first match wins) lives in
 * lib/security/trust-rules.ts; this page is its friendly front door.
 */
import { useState } from "react"
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  ShieldCheck, Trash2, Plus, AlertTriangle, ScrollText, ChevronDown, ChevronRight,
  Lock, Ban, HandCoins, Send, Rocket, Server, Settings2, Info, CheckCircle2, Globe,
} from "../components/lucide"

interface TrustRule {
  id: string
  scope: "once" | "task" | "project" | "always"
  dimension: "source" | "tool" | "action"
  pattern: string
  effect: "allow" | "deny" | "deny_block"
  task_id: string | null
  project_id: string | null
  created_at: string
  revoked_at: string | null
}

interface AuditEntry {
  id: string
  event_type: "grant" | "revoke" | "use" | "hard_limit_block"
  rule_id: string | null
  task_id: string | null
  pattern: string
  triggered_by: string
  created_at: string
}

interface ProtectedCategory {
  id: string
  label: string
  enforcement: "always" | "grantable"
  description: string
}

const CATEGORY_ICONS: Record<string, typeof HandCoins> = {
  money: HandCoins, deletion: Trash2, production: Rocket, system_config: Server, messaging: Send, publishing: Globe,
}

const SCOPE_ORDER: TrustRule["scope"][] = ["always", "project", "task", "once"]
const SCOPE_LABELS: Record<TrustRule["scope"], string> = {
  always:  "Always (applies to everything)",
  project: "Just this project",
  task:    "Just this task (forgotten when the task ends)",
  once:    "One time only",
}
// Plain-language labels for the developer-y fields.
const DIMENSION_LABELS: Record<TrustRule["dimension"], string> = {
  tool: "a tool", source: "a website/source", action: "an action",
}
const EFFECT_LABELS: Record<TrustRule["effect"], { label: string; cls: string }> = {
  allow:      { label: "Allow without asking", cls: "bg-green-500/20 text-green-300" },
  deny:       { label: "Always ask me first",  cls: "bg-amber-500/20 text-amber-300" },
  deny_block: { label: "Never allow (block)",  cls: "bg-red-700/30 text-red-200" },
}

// Safe, correct quick-grants (patterns match lib/security/trust-rules.ts).
const QUICK_GRANTS: { label: string; hint: string; body: Partial<TrustRule> }[] = [
  { label: "Let agents read the web freely", hint: "Browsing and fetching pages never asks you.",
    body: { scope: "always", dimension: "tool", pattern: "web_fetch:*", effect: "allow" } },
  { label: "Always ask before running terminal commands", hint: "Shell/Bash commands stop for your OK.",
    body: { scope: "always", dimension: "tool", pattern: "bash", effect: "deny" } },
]

function HowItWorks() {
  const [open, setOpen] = useState(false)
  return (
    <div className="rounded-lg border border-sc-border bg-sc-surface">
      <button onClick={() => setOpen((v) => !v)} className="w-full flex items-center gap-2 px-4 py-3 text-sm font-medium text-sc-text">
        <Info size={15} className="text-sc-muted" /> How Trust works
        <span className="ml-auto">{open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
      </button>
      {open && (
        <div className="px-4 pb-4 space-y-3 text-xs text-sc-muted leading-relaxed">
          <p>
            SandCastles agents can take real actions for you - browse the web, run tools, edit files, send messages.
            Trust decides which of those they can do <span className="text-sc-text-secondary">on their own</span> and which
            ones <span className="text-sc-text-secondary">stop to ask you first</span>. Think of it as a dial between
            “ask me about everything” and “go ahead, I trust you.”
          </p>
          <p>
            The idea (used across AI-agent tools) is simple: let the agent move fast on safe, low-stakes work, and slow
            down only when an action is <span className="text-sc-text-secondary">costly, irreversible, or public</span> -
            spending money, deleting data, messaging people, deploying. Those always get a human check.
          </p>
          <div>
            <div className="text-sc-text-secondary font-medium mb-1">When an agent wants to do something, three things can happen:</div>
            <ul className="space-y-1 pl-1">
              <li className="flex items-start gap-2"><Ban size={13} className="text-red-400 mt-0.5 shrink-0" /> <span><strong className="text-sc-text">Blocked</strong> - a rule (or a protected category) forbids it. It won't run.</span></li>
              <li className="flex items-start gap-2"><HandCoins size={13} className="text-amber-400 mt-0.5 shrink-0" /> <span><strong className="text-sc-text">Ask you</strong> - it pauses for your approval (a permission prompt / PIN for the risky stuff).</span></li>
              <li className="flex items-start gap-2"><CheckCircle2 size={13} className="text-green-400 mt-0.5 shrink-0" /> <span><strong className="text-sc-text">Allowed</strong> - a rule you granted lets it proceed without interrupting you.</span></li>
            </ul>
          </div>
          <p className="text-sc-dim">
            A “block” always wins over an “allow,” so a safety rule can never be accidentally overridden. And the protected
            categories below can never be turned off - they're the hard floor.
          </p>
        </div>
      )}
    </div>
  )
}

function ProtectedCategories({ categories }: { categories: ProtectedCategory[] }) {
  return (
    <div className="rounded-lg border border-sc-border bg-sc-surface p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Lock size={15} className="text-sc-accent" />
        <h2 className="text-sm font-semibold text-white">Protected categories</h2>
        <span className="text-xs text-sc-dim">the high-stakes things agents never do on their own</span>
      </div>
      <p className="text-[11px] text-sc-dim">
        These are built in and always on. An agent can never spend money, delete data, or touch production by itself -
        it stops for you every time. Two of them (messaging, publishing) can be pre-approved if you choose to grant them below.
      </p>
      <div className="grid sm:grid-cols-2 gap-2">
        {categories.map((c) => {
          const Icon = CATEGORY_ICONS[c.id] ?? Settings2
          return (
            <div key={c.id} className="rounded-lg border border-sc-border bg-sc-bg-raised p-3">
              <div className="flex items-center gap-2 mb-1">
                <Icon size={15} className="text-sc-muted shrink-0" />
                <span className="text-sm font-medium text-sc-text-bright">{c.label}</span>
                <span className={`ml-auto shrink-0 text-[10px] px-1.5 py-0.5 rounded ${c.enforcement === "always" ? "bg-red-500/15 text-red-300" : "bg-amber-500/15 text-amber-300"}`}>
                  {c.enforcement === "always" ? "Always asks you" : "Ask (grantable)"}
                </span>
              </div>
              <p className="text-[11px] text-sc-muted leading-relaxed">{c.description}</p>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function CreateForm({ onCreated }: { onCreated: () => void }) {
  const qc = useQueryClient()
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [scope, setScope] = useState<TrustRule["scope"]>("always")
  const [dimension, setDimension] = useState<TrustRule["dimension"]>("tool")
  const [pattern, setPattern] = useState("")
  const [effect, setEffect] = useState<TrustRule["effect"]>("allow")
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const post = async (body: Record<string, unknown>) => {
    await apiFetch("/v1/trust/rules", { method: "POST", body: JSON.stringify(body) })
    onCreated()
    qc.invalidateQueries({ queryKey: ["trust-categories"] })
  }

  const submit = async () => {
    if (!pattern.trim() || submitting) return
    setSubmitting(true); setError(null)
    try {
      await post({ scope, dimension, pattern: pattern.trim(), effect })
      setPattern("")
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed")
    } finally { setSubmitting(false) }
  }

  return (
    <div className="rounded-lg border border-sc-border bg-sc-surface p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Plus size={14} className="text-sc-accent" />
        <h2 className="text-sm font-medium text-white">Grant or restrict a permission</h2>
      </div>

      {/* One-click common grants */}
      <div className="grid sm:grid-cols-2 gap-2">
        {QUICK_GRANTS.map((g) => (
          <button key={g.label} onClick={() => post(g.body).catch(() => {})}
            className="text-left rounded-lg border border-sc-border bg-sc-bg-raised px-3 py-2 hover:border-sc-accent/40 transition-colors">
            <div className="text-xs font-medium text-sc-text-bright">{g.label}</div>
            <div className="text-[11px] text-sc-dim mt-0.5">{g.hint}</div>
          </button>
        ))}
      </div>

      {/* Advanced manual builder */}
      <button onClick={() => setShowAdvanced((v) => !v)} className="flex items-center gap-1 text-[11px] text-sc-muted hover:text-sc-text">
        {showAdvanced ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Custom rule
      </button>
      {showAdvanced && (
        <div className="space-y-2 rounded-lg border border-sc-border bg-sc-bg-raised p-3">
          <div className="flex items-center gap-1.5 text-xs text-sc-muted flex-wrap">
            <select value={effect} onChange={(e) => setEffect(e.target.value as TrustRule["effect"])}
              className="bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-xs text-sc-text-bright">
              <option value="allow">Allow without asking</option>
              <option value="deny">Always ask first</option>
              <option value="deny_block">Never allow</option>
            </select>
            <select value={dimension} onChange={(e) => setDimension(e.target.value as TrustRule["dimension"])}
              className="bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-xs text-sc-text-bright">
              <option value="tool">a tool</option><option value="source">a website/source</option><option value="action">an action</option>
            </select>
            <span>matching</span>
            <select value={scope} onChange={(e) => setScope(e.target.value as TrustRule["scope"])}
              className="bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-xs text-sc-text-bright">
              <option value="always">always</option><option value="project">this project</option>
              <option value="task">this task</option><option value="once">once</option>
            </select>
          </div>
          <input
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            placeholder='Pattern - e.g. web_fetch:*  ·  web_fetch:arxiv.org  ·  bash  ·  Bash(git status)'
            className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-1.5 text-xs text-sc-text-bright font-mono"
          />
          <div className="flex items-center gap-2">
            <button onClick={submit} disabled={!pattern.trim() || submitting}
              className="px-3 py-1.5 rounded text-xs bg-sc-accent hover:bg-sc-accent-hover text-white disabled:opacity-50">
              {submitting ? "Saving…" : "Add rule"}
            </button>
            <span className="text-[10px] text-sc-dim">
              A tool is something the agent uses (web_fetch, bash…). Use <code className="font-mono">tool:*</code> to match everything under it.
            </span>
          </div>
          {error && <p className="text-[11px] text-red-400">{error}</p>}
        </div>
      )}
    </div>
  )
}

export default function Trust() {
  const qc = useQueryClient()
  const [showAudit, setShowAudit] = useState(false)

  const { data, isLoading } = useQuery({
    queryKey: ["trust-rules"],
    queryFn: () => apiFetch<{ rules: TrustRule[] }>("/v1/trust/rules?active_only=true"),
  })
  const { data: catData } = useQuery({
    queryKey: ["trust-categories"],
    queryFn: () => apiFetch<{ categories: ProtectedCategory[]; rule_counts: Record<string, number> }>("/v1/trust/categories"),
  })
  const { data: auditData } = useQuery({
    queryKey: ["trust-audit"],
    queryFn: () => apiFetch<{ entries: AuditEntry[] }>("/v1/trust/audit-log?limit=50"),
    enabled: showAudit,
  })

  const revoke = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/trust/rules/${id}`, { method: "DELETE" }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["trust-rules"] }); qc.invalidateQueries({ queryKey: ["trust-categories"] }) },
  })

  const grouped = (data?.rules ?? []).reduce<Record<string, TrustRule[]>>((acc, r) => {
    (acc[r.scope] ??= []).push(r); return acc
  }, {})

  return (
    <div className="space-y-5 max-w-4xl">
      <div className="flex items-center gap-2">
        <ShieldCheck size={20} className="text-sc-accent" />
        <h1 className="text-2xl font-bold text-white">Trust &amp; Permissions</h1>
      </div>
      <p className="text-sm text-sc-muted max-w-2xl leading-relaxed">
        Decide how much SandCastles' AI agents can do on their own - and what has to stop and ask you first.
        Agents move fast on safe work; anything costly, irreversible, or public waits for your OK.
      </p>

      <HowItWorks />

      {catData?.categories && <ProtectedCategories categories={catData.categories} />}

      <CreateForm onCreated={() => qc.invalidateQueries({ queryKey: ["trust-rules"] })} />

      {/* Your standing permissions */}
      <div>
        <h2 className="text-sm font-semibold text-white mb-2">Your permissions{data?.rules.length ? <span className="text-sc-dim font-normal"> ({data.rules.length})</span> : null}</h2>
        {isLoading ? (
          <p className="text-sm text-sc-dim">Loading…</p>
        ) : (data?.rules.length ?? 0) === 0 ? (
          <div className="p-6 text-center rounded-lg border border-dashed border-sc-border bg-sc-surface">
            <ShieldCheck size={26} className="mx-auto text-sc-meta mb-2" />
            <p className="text-sm text-sc-muted">No custom permissions yet.</p>
            <p className="text-xs text-sc-dim mt-1">The protected categories above are always in effect. Add a rule above, or grant one when an agent asks during a task.</p>
          </div>
        ) : (
          <div className="space-y-3">
            {SCOPE_ORDER.map((scope) => {
              const rules = grouped[scope] ?? []
              if (rules.length === 0) return null
              return (
                <div key={scope} className="rounded-lg border border-sc-border bg-sc-surface">
                  <header className="px-4 py-2 border-b border-sc-border">
                    <h3 className="text-xs font-medium text-sc-text-secondary">{SCOPE_LABELS[scope]} <span className="text-sc-dim">({rules.length})</span></h3>
                  </header>
                  <ul className="divide-y divide-sc-border/60">
                    {rules.map((r) => (
                      <li key={r.id} className="flex items-center gap-3 px-4 py-2">
                        <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium shrink-0 ${EFFECT_LABELS[r.effect].cls}`}>{EFFECT_LABELS[r.effect].label}</span>
                        <span className="text-[11px] text-sc-dim shrink-0">{DIMENSION_LABELS[r.dimension]}:</span>
                        <span className="font-mono text-xs text-sc-text-bright truncate flex-1">{r.pattern}</span>
                        <button onClick={() => revoke.mutate(r.id)} disabled={revoke.isPending} className="text-sc-dim hover:text-red-400 p-1" title="Remove this permission">
                          <Trash2 size={12} />
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Activity log */}
      <div>
        <button onClick={() => setShowAudit((v) => !v)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs bg-sc-elevated hover:bg-sc-border-strong text-sc-text-secondary">
          <ScrollText size={12} /> {showAudit ? "Hide" : "Show"} activity log
          <span className="text-sc-dim">- what agents did and what was blocked</span>
        </button>
        {showAudit && (
          <div className="mt-2 rounded-lg border border-sc-border bg-sc-surface p-2 max-h-96 overflow-y-auto">
            {(auditData?.entries ?? []).length === 0 && <p className="text-xs text-sc-dim p-2">Nothing logged yet.</p>}
            {(auditData?.entries ?? []).map((e) => (
              <div key={e.id} className={`text-[11px] rounded px-2 py-1 mb-1 ${
                e.event_type === "hard_limit_block" ? "bg-red-500/15 text-red-300" :
                e.event_type === "revoke" ? "bg-orange-500/10 text-orange-300" :
                e.event_type === "grant"  ? "bg-sc-accent/10 text-sc-accent" :
                                            "bg-sc-elevated/40 text-sc-text-secondary"
              }`}>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-sc-dim shrink-0">{new Date(e.created_at).toLocaleTimeString()}</span>
                  <span className="font-medium shrink-0">{
                    e.event_type === "hard_limit_block" ? <span className="inline-flex items-center gap-1"><AlertTriangle size={10} /> blocked (protected)</span> :
                    e.event_type === "grant" ? "you allowed" :
                    e.event_type === "revoke" ? "you removed" : "agent used"
                  }</span>
                  <span className="font-mono text-sc-text-bright truncate flex-1">{e.pattern}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
