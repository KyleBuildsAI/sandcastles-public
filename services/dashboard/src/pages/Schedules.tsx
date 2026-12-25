import { useState, useEffect, useRef } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { Link } from "react-router-dom"
import { apiFetch } from "../lib/api"
import {
  Pencil, Trash2, Power, Play, X, Calendar, Wand2, Loader2, Cog, RotateCw, ChevronDown, ChevronRight, List, CalendarDays,
  Sunrise, Bot, Mail, CalendarCheck, ListChecks, CloudRain, TrendingUp, Users, Droplet, Pill, CreditCard, Wallet,
  NotebookPen, BookOpen, Languages, Lightbulb, Rss, Search, Cake,
} from "../components/lucide"
import { formatDateTime } from "../lib/datetime"
import { getSelectableModels } from "../lib/model-selection"
import ScheduleCalendar from "../components/ScheduleCalendar"
import { cronToSchedule, describeSchedule } from "../components/workflow/schedule"

interface Schedule {
  id: string
  name: string
  description: string | null
  cron: string
  timezone: string
  prompt: string | null
  workflow_id: string | null
  widget_id: string | null
  assistant_id: string | null
  project_id: string | null
  conversation_id: string | null
  enabled: boolean
  last_run_at: string | null
  next_run_at: string | null
  run_count: number
  created_at: string
  updated_at: string
}

interface RecentRun {
  id: string
  status: string
  created_at: string
  completed_at: string | null
  error_details: unknown | null
}

interface AssistantListItem {
  id: string
  slug: string
  name: string
}

interface ProjectListItem {
  slug: string
  name: string
  id?: string
}

interface FormState {
  name: string
  description: string
  cron: string
  timezone: string
  prompt: string
  assistant_id: string
  project_id: string
  enabled: boolean
}

const emptyForm: FormState = {
  name: "",
  description: "",
  cron: "0 8 * * *",
  timezone: "America/Los_Angeles",
  prompt: "",
  assistant_id: "",
  project_id: "",
  enabled: true,
}

const CRON_PRESETS: Array<{ label: string; cron: string }> = [
  { label: "Daily at 8 AM", cron: "0 8 * * *" },
  { label: "Daily at noon", cron: "0 12 * * *" },
  { label: "Fridays at 5 PM", cron: "0 17 * * 5" },
  { label: "Every 15 minutes", cron: "*/15 * * * *" },
  { label: "Every hour", cron: "0 * * * *" },
  { label: "First of every month", cron: "0 0 1 * *" },
]

// Turn a raw cron into plain English ("Runs every day at 8:00 AM, Pacific
// Time"). Falls back to the raw cron for shapes the builder doesn't recognise.
function cronToEnglish(cron: string, timezone: string): string {
  const parsed = cronToSchedule(cron)
  if (!parsed) return cron
  return describeSchedule({ ...parsed, timezone })
}

// Popular starting points shown in the AI Generate modal. Sourced from common
// personal-assistant automations (morning briefings, news/AI digests, inbox
// triage, calendar summaries, weekly reviews, habit/bill reminders, market
// digests, meeting prep, etc.). Clicking one fills the description box; the
// user edits and generates from there.
const STARTER_TASKS: Array<{ icon: typeof Wand2; label: string; prompt: string }> = [
  { icon: Sunrise, label: "Morning briefing", prompt: "Every day at 7:00 AM, send me a morning briefing with today's weather, my calendar, the top news headlines, and my to-do list." },
  { icon: Bot, label: "AI & tech news", prompt: "Every weekday at 8:00 AM, research the latest AI and technology news and email me a ranked digest of the most important stories." },
  { icon: CalendarDays, label: "Today's calendar", prompt: "Every morning at 8:00 AM, summarize today's calendar events and flag anything I need to prepare for." },
  { icon: Mail, label: "Inbox summary", prompt: "Every day at 9:00 AM, summarize my unread email and highlight anything urgent or time-sensitive." },
  { icon: CalendarCheck, label: "Weekly review", prompt: "Every Friday at 4:00 PM, summarize what I accomplished this week and outline my priorities for next week." },
  { icon: ListChecks, label: "Daily top 3", prompt: "Every morning at 6:00 AM, review my open tasks and give me my top 3 priorities for today." },
  { icon: CloudRain, label: "Weather alert", prompt: "Every day at 6:30 AM, check today's forecast and warn me if rain, snow, or severe weather is expected." },
  { icon: TrendingUp, label: "Market digest", prompt: "Every weekday at 6:00 AM, send me a market summary with the price and daily change of the stocks and crypto I follow." },
  { icon: Users, label: "Meeting prep", prompt: "Every weekday at 7:30 AM, research the people and companies in today's meetings and send me a prep brief." },
  { icon: Droplet, label: "Hydrate & move", prompt: "Every 2 hours from 9 AM to 6 PM on weekdays, remind me to drink water and stand up." },
  { icon: Pill, label: "Medication reminder", prompt: "Every day at 8:00 AM and 8:00 PM, remind me to take my medications." },
  { icon: CreditCard, label: "Bills due", prompt: "On the 1st of every month, remind me which bills and subscriptions are due this month." },
  { icon: Wallet, label: "Weekly spending", prompt: "Every Sunday at 5:00 PM, summarize my spending this week and how it compares to my budget." },
  { icon: NotebookPen, label: "Journaling prompt", prompt: "Every evening at 9:00 PM, send me a reflective journaling prompt for the day." },
  { icon: BookOpen, label: "Word of the day", prompt: "Every morning at 7:00 AM, send me a new vocabulary word, an interesting fact, and an inspiring quote." },
  { icon: Languages, label: "Language practice", prompt: "Every day at 12:00 PM, give me a short Spanish lesson with 5 useful phrases to learn." },
  { icon: Lightbulb, label: "Content ideas", prompt: "Every Monday at 10:00 AM, generate 5 content ideas and draft social posts for the week." },
  { icon: Rss, label: "Blog & newsletter digest", prompt: "Every day at 8:00 AM, summarize the newest posts from my favorite blogs and newsletters." },
  { icon: Search, label: "Brand monitoring", prompt: "Every weekday at 9:00 AM, search the web for mentions of my brand and competitors and summarize what's new." },
  { icon: Cake, label: "Birthday reminders", prompt: "Every morning at 8:00 AM, remind me of birthdays and anniversaries coming up in the next 3 days." },
]

function formatRelative(iso: string | null): string {
  if (!iso) return "-"
  const date = new Date(iso)
  const diffMs = date.getTime() - Date.now()
  const absMs = Math.abs(diffMs)
  const sec = Math.round(absMs / 1000)
  const min = Math.round(sec / 60)
  const hour = Math.round(min / 60)
  const day = Math.round(hour / 24)
  const past = diffMs < 0
  let unit: string
  if (sec < 60) unit = `${sec}s`
  else if (min < 60) unit = `${min}m`
  else if (hour < 24) unit = `${hour}h`
  else unit = `${day}d`
  return past ? `${unit} ago` : `in ${unit}`
}

function ScheduleForm({
  mode,
  initial,
  assistants,
  projects,
  onCancel,
  onSubmit,
  submitting,
  error,
}: {
  mode: "create" | "edit"
  initial: Partial<FormState>
  assistants: AssistantListItem[]
  projects: ProjectListItem[]
  onCancel: () => void
  onSubmit: (form: FormState) => void
  submitting: boolean
  error: string | null
}) {
  const [form, setForm] = useState<FormState>({ ...emptyForm, ...initial })
  const [previewNext, setPreviewNext] = useState<string[]>([])
  const [previewError, setPreviewError] = useState<string | null>(null)

  const update = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }))

  // Debounced cron preview
  useEffect(() => {
    if (!form.cron) {
      setPreviewNext([])
      setPreviewError(null)
      return
    }
    const timer = setTimeout(async () => {
      try {
        const result = await apiFetch<{ next: string[] }>("/v1/schedules/preview-cron", {
          method: "POST",
          body: JSON.stringify({ cron: form.cron, timezone: form.timezone }),
        })
        setPreviewNext(result.next)
        setPreviewError(null)
      } catch (err) {
        setPreviewNext([])
        setPreviewError(err instanceof Error ? err.message : "invalid cron")
      }
    }, 300)
    return () => clearTimeout(timer)
  }, [form.cron, form.timezone])

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4 overflow-y-auto" onClick={onCancel}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-5xl w-full max-h-[92vh] overflow-hidden flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between p-4 border-b border-sc-border">
          <h2 className="text-lg font-bold text-white">{mode === "create" ? "Create Schedule" : `Edit ${form.name}`}</h2>
          <button onClick={onCancel} className="text-sc-dim hover:text-white"><X size={18} /></button>
        </div>

        <div className="flex-1 overflow-hidden grid grid-cols-1 lg:grid-cols-2">
          {/* Form */}
          <div className="overflow-y-auto p-4 space-y-3 border-r border-sc-border">
            <div>
              <label className="text-xs text-sc-dim block mb-1">Name</label>
              <input
                value={form.name}
                onChange={(e) => update("name", e.target.value)}
                placeholder="Morning Email Summary"
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
              />
            </div>

            <div>
              <label className="text-xs text-sc-dim block mb-1">Description (optional)</label>
              <textarea
                value={form.description}
                onChange={(e) => update("description", e.target.value)}
                rows={2}
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
              />
            </div>

            <div>
              <label className="text-xs text-sc-dim block mb-1">Cron expression</label>
              <input
                value={form.cron}
                onChange={(e) => update("cron", e.target.value)}
                placeholder="0 8 * * *"
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright font-mono"
              />
              <div className="flex flex-wrap gap-1 mt-2">
                {CRON_PRESETS.map((p) => (
                  <button
                    key={p.cron}
                    type="button"
                    onClick={() => update("cron", p.cron)}
                    className="px-2 py-0.5 rounded text-[10px] bg-sc-elevated text-sc-muted hover:bg-sc-border-strong"
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="text-xs text-sc-dim block mb-1">Timezone</label>
              <input
                value={form.timezone}
                onChange={(e) => update("timezone", e.target.value)}
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
              />
            </div>

            <div>
              <label className="text-xs text-sc-dim block mb-1">Prompt ({form.prompt.length} chars)</label>
              <textarea
                value={form.prompt}
                onChange={(e) => update("prompt", e.target.value)}
                rows={6}
                placeholder="What this schedule should do each time it fires..."
                className="w-full bg-sc-bg border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright font-mono"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-sc-dim block mb-1">Assistant</label>
                <select
                  value={form.assistant_id}
                  onChange={(e) => update("assistant_id", e.target.value)}
                  className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
                >
                  <option value="">Default</option>
                  {assistants.map((a) => (
                    <option key={a.id} value={a.id}>{a.name} ({a.slug})</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-xs text-sc-dim block mb-1">Project</label>
                <select
                  value={form.project_id}
                  onChange={(e) => update("project_id", e.target.value)}
                  className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
                >
                  <option value="">None</option>
                  {projects.map((p) => (
                    <option key={p.id ?? p.slug} value={p.id ?? p.slug}>{p.name}</option>
                  ))}
                </select>
              </div>
            </div>

            <label className="flex items-center gap-2 text-sm text-sc-text-secondary">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => update("enabled", e.target.checked)}
              />
              Enabled (will fire on schedule)
            </label>

            {error && (
              <div className="p-2 rounded bg-red-500/10 border border-red-500/30 text-xs text-red-400">{error}</div>
            )}
          </div>

          {/* Live preview */}
          <div className="overflow-y-auto p-4 bg-sc-bg">
            <div className="text-xs text-sc-dim mb-2">Next 5 runs</div>
            {previewError ? (
              <div className="p-2 rounded bg-red-500/10 border border-red-500/30 text-xs text-red-400">
                {previewError}
              </div>
            ) : previewNext.length === 0 ? (
              <p className="text-xs text-sc-meta">Enter a cron expression to preview...</p>
            ) : (
              <ul className="space-y-1">
                {previewNext.map((iso, i) => (
                  <li key={i} className="text-xs text-sc-text-secondary font-mono">
                    {new Date(iso).toLocaleString()}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <div className="flex justify-end gap-2 p-4 border-t border-sc-border">
          <button onClick={onCancel} className="px-4 py-2 rounded text-sm text-sc-muted hover:text-white">Cancel</button>
          <button
            onClick={() => onSubmit(form)}
            disabled={submitting}
            className="px-4 py-2 rounded text-sm bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50"
          >
            {submitting ? "Saving..." : mode === "create" ? "Create" : "Save Changes"}
          </button>
        </div>
      </div>
    </div>
  )
}

// AI-assisted draft generator. Takes a free-text description and
// returns a partial FormState the parent drops into the create modal.
// The user always sees + can edit the generated values before any
// schedule row is inserted.
function AiGenerateModal({ onCancel, onAccept }: {
  onCancel: () => void;
  onAccept: (draft: Partial<FormState>) => void;
}) {
  const [description, setDescription] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  // Per-call model override. Empty string → backend default (claude-haiku).
  // Mirrors the Draw AI Generate dialog pattern.
  const [selectedModel, setSelectedModel] = useState<string>("")

  const { data: modelsData } = useQuery({
    queryKey: ["models-for-schedule-generate"],
    queryFn: () => apiFetch<{ models: Array<{ name: string; tier: string; provider: string; enabled: boolean; favorited?: boolean; health_status?: string | null }> }>("/v1/models"),
  })
  // Favorites-only execution selector - Models page is the discovery surface.
  const availableModels = getSelectableModels(modelsData?.models ?? [], { excludeDisabled: true, excludeUnhealthy: true })

  useEffect(() => { inputRef.current?.focus() }, [])

  const submit = async () => {
    const trimmed = description.trim()
    if (!trimmed || submitting) return
    setSubmitting(true)
    setError(null)
    setWarning(null)
    try {
      const result = await apiFetch<{
        draft: { name: string; description: string; cron: string; timezone: string; prompt: string };
        cron_valid: boolean;
        cron_error: string | null;
      }>("/v1/schedules/generate-from-prompt", {
        method: "POST",
        body: JSON.stringify({
          description: trimmed,
          ...(selectedModel ? { model: selectedModel } : {}),
        }),
      })
      if (!result.cron_valid && result.cron_error) {
        // Hand the draft to the parent anyway - the user sees the
        // warning in the create modal's existing cron-preview pane.
        setWarning(`Generator returned an invalid cron (${result.cron_error}). The draft has been dropped into the form anyway - fix the cron field and continue.`)
      }
      onAccept({
        name: result.draft.name,
        description: result.draft.description,
        cron: result.draft.cron,
        timezone: result.draft.timezone,
        prompt: result.draft.prompt,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onCancel}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-xl w-full overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between p-4 border-b border-sc-border">
          <div className="flex items-center gap-2">
            <Wand2 size={16} className="text-sc-accent" />
            <h2 className="text-lg font-bold text-white">Generate a scheduled task</h2>
          </div>
          <button onClick={onCancel} className="text-sc-dim hover:text-white"><X size={18} /></button>
        </div>

        <div className="p-4 space-y-3">
          <div>
            <label className="text-xs text-sc-dim block mb-1">Describe what you want</label>
            <textarea
              ref={inputRef}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit() } }}
              rows={4}
              placeholder='e.g. "Summarize my calendar every weekday morning at 8am" or "Email me a weekly report Fridays at 5pm"'
              className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
            />
            <p className="text-[10px] text-sc-dim mt-1">Cmd/Ctrl+Enter to generate. The draft drops into the create form for review - nothing is saved until you click Create.</p>
          </div>

          {/* Popular starting points - tap one to fill the box, then edit and generate. */}
          <div>
            <label className="text-[10px] text-sc-dim uppercase tracking-wide block mb-1.5">Popular starting points - tap one to fill the box</label>
            <div className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto pr-1">
              {STARTER_TASKS.map((t) => (
                <button
                  key={t.label}
                  type="button"
                  onClick={() => { setDescription(t.prompt); inputRef.current?.focus() }}
                  title={t.prompt}
                  className="flex items-center gap-1.5 px-2 py-1 rounded-full text-[11px] bg-sc-elevated border border-sc-border-strong text-sc-text-secondary hover:border-sc-accent hover:text-sc-accent transition-colors"
                >
                  <t.icon size={12} className="shrink-0" />
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label className="text-[10px] text-sc-dim uppercase tracking-wide block mb-1.5">Model</label>
            <select
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
              disabled={submitting}
              className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-xs text-sc-text-bright disabled:opacity-50"
            >
              <option value="">Default (claude-haiku)</option>
              {availableModels
                .filter((m) => m.name !== "claude-haiku")
                .map((m) => (
                  <option key={m.name} value={m.name}>
                    {m.favorited ? "★ " : ""}{m.name} - {m.provider} / {m.tier}
                  </option>
                ))}
            </select>
          </div>

          {error && (
            <div className="p-2 rounded bg-red-500/10 border border-red-500/30 text-xs text-red-400">{error}</div>
          )}
          {warning && (
            <div className="p-2 rounded bg-yellow-500/10 border border-yellow-500/30 text-xs text-yellow-300">{warning}</div>
          )}
        </div>

        <div className="flex justify-end gap-2 p-4 border-t border-sc-border">
          <button onClick={onCancel} className="px-4 py-2 rounded text-sm text-sc-muted hover:text-white">Cancel</button>
          <button
            onClick={submit}
            disabled={submitting || description.trim().length === 0}
            className="flex items-center gap-1.5 px-4 py-2 rounded text-sm bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50"
          >
            {submitting ? <><Loader2 size={14} className="animate-spin" /> Generating…</> : <><Wand2 size={14} /> Generate draft</>}
          </button>
        </div>
      </div>
    </div>
  )
}

function ConfirmDelete({ name, onCancel, onConfirm, pending }: { name: string; onCancel: () => void; onConfirm: () => void; pending: boolean }) {
  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onCancel}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-md w-full p-6" onClick={(e) => e.stopPropagation()}>
        <h2 className="text-lg font-bold text-white mb-2">Delete schedule '{name}'?</h2>
        <p className="text-sm text-sc-muted mb-4">
          This will cancel the scheduled job and remove its history. Existing task runs will be preserved.
        </p>
        <div className="flex justify-end gap-2">
          <button onClick={onCancel} className="px-4 py-2 rounded text-sm text-sc-muted hover:text-white">Cancel</button>
          <button
            onClick={onConfirm}
            disabled={pending}
            className="px-4 py-2 rounded text-sm bg-red-600 text-white hover:bg-red-500 disabled:opacity-50"
          >
            {pending ? "Deleting..." : "Delete"}
          </button>
        </div>
      </div>
    </div>
  )
}

function ScheduleDetail({ scheduleId, onClose }: { scheduleId: string; onClose: () => void }) {
  const { data } = useQuery({
    queryKey: ["schedule-detail", scheduleId],
    queryFn: () => apiFetch<{ schedule: Schedule; recent_runs: RecentRun[] }>(`/v1/schedules/${scheduleId}`),
    refetchInterval: 5000,
  })

  if (!data) return null
  const recent = data.recent_runs

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-2xl w-full max-h-[80vh] overflow-y-auto p-4" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg font-bold text-white">{data.schedule.name} - Recent Runs</h2>
          <button onClick={onClose} className="text-sc-dim hover:text-white"><X size={18} /></button>
        </div>
        {recent.length === 0 ? (
          <p className="text-sm text-sc-dim">No runs yet.</p>
        ) : (
          <div className="space-y-1">
            {recent.map((r) => (
              <Link
                key={r.id}
                to={`/tasks/${r.id}`}
                className="flex items-center gap-3 p-2 rounded border border-sc-border bg-sc-surface/50 hover:bg-sc-elevated/50"
              >
                <span className={`text-[10px] px-1.5 py-0.5 rounded uppercase font-medium ${
                  r.status === "completed" ? "bg-green-500/10 text-green-400"
                  : r.status === "failed" ? "bg-red-500/10 text-red-400"
                  : "bg-sc-accent/10 text-sc-accent"
                }`}>{r.status}</span>
                <span className="text-xs text-sc-text-secondary font-mono">{r.id.slice(0, 8)}...</span>
                <span className="text-xs text-sc-dim ml-auto">{new Date(r.created_at).toLocaleString()}</span>
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

// v1.5.0 - System Schedules panel. Lists codebase-owned background
// jobs (weekly report, daily backup, daily prune, OpenRouter
// catalog refresh). These cannot be edited or deleted - only run
// now or re-armed if the delayed BullMQ entry was lost.
interface LastRun {
  status: "success" | "error" | "unknown"
  ran_at: string | null
  message: string | null
}
interface SystemJobLogEntry { id: string; level: string; message: string; created_at: string }
interface SystemJobStatus {
  jobId: string
  name: string
  description: string
  cadence: string
  category: "Models" | "Observability" | "Storage" | "Heartbeat"
  scheduled: boolean
  next_run_iso: string | null
  delay_seconds: number | null
  last_run: LastRun
}

const CATEGORY_COLORS: Record<string, string> = {
  Models: "bg-purple-500/20 text-purple-300 border-purple-700/40",
  Observability: "bg-sc-accent/20 text-sc-accent border-sc-accent/40",
  Storage: "bg-emerald-500/20 text-emerald-300 border-emerald-700/40",
  Heartbeat: "bg-rose-500/20 text-rose-300 border-rose-700/40",
}

function StatusDot({ status }: { status: LastRun["status"] }) {
  const cls =
    status === "success" ? "bg-green-500"
    : status === "error" ? "bg-red-500"
    : "bg-sc-meta"
  const title =
    status === "success" ? "Last run succeeded"
    : status === "error" ? "Last run failed"
    : "No run recorded yet"
  return <span title={title} className={`inline-block w-2 h-2 rounded-full ${cls}`} />
}

const LEVEL_TONE: Record<string, string> = {
  debug: "text-sc-dim",
  info: "text-sc-text-secondary",
  warn: "text-amber-300",
  error: "text-red-300",
}

function SystemJobRow({ job }: { job: SystemJobStatus }) {
  const qc = useQueryClient()
  const [logsOpen, setLogsOpen] = useState(false)

  const { data: logsData, isLoading: logsLoading } = useQuery({
    queryKey: ["system-job-logs", job.jobId],
    queryFn: () => apiFetch<{ entries: SystemJobLogEntry[] }>(`/v1/schedules/system/${job.jobId}/logs?limit=20`),
    enabled: logsOpen,
  })

  const runNow = useMutation({
    mutationFn: () => apiFetch<{ ok: boolean }>(`/v1/schedules/system/${job.jobId}/run-now`, { method: "POST" }),
    onSuccess: () => {
      setTimeout(() => qc.invalidateQueries({ queryKey: ["system-schedules"] }), 4000)
      setTimeout(() => qc.invalidateQueries({ queryKey: ["system-schedules"] }), 12000)
      setTimeout(() => qc.invalidateQueries({ queryKey: ["system-job-logs", job.jobId] }), 6000)
    },
  })

  const rearm = useMutation({
    mutationFn: () => apiFetch<{ ok: boolean }>(`/v1/schedules/system/${job.jobId}/rearm`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["system-schedules"] }),
  })

  return (
    <div className="px-4 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <StatusDot status={job.last_run.status} />
            <span className="text-sm font-medium text-sc-text-strong">{job.name}</span>
            <span className={`text-[10px] px-1.5 py-0.5 rounded border ${CATEGORY_COLORS[job.category] ?? "bg-sc-border-strong text-sc-text-secondary border-sc-meta"}`}>
              {job.category}
            </span>
            {!job.scheduled && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-red-500/20 text-red-300 border border-red-700/40">
                not scheduled
              </span>
            )}
          </div>
          <p className="text-xs text-sc-muted mt-1 leading-relaxed">{job.description}</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-sc-dim mt-1.5">
            <span>cadence: {job.cadence}</span>
            <span>
              last run:{" "}
              {job.last_run.ran_at ? (
                <span className={job.last_run.status === "error" ? "text-red-300" : "text-sc-muted"}>
                  {formatDateTime(job.last_run.ran_at)}
                </span>
              ) : (
                <span className="text-sc-meta">never</span>
              )}
            </span>
            {job.scheduled && job.next_run_iso ? (
              <span>next run: {formatDateTime(job.next_run_iso)}</span>
            ) : (
              <span>next run: -</span>
            )}
            <span className="font-mono text-sc-meta">{job.jobId}</span>
          </div>
          {job.last_run.message && (
            <div className={`text-[11px] mt-1 ${job.last_run.status === "error" ? "text-red-300" : "text-sc-dim"}`}>
              {job.last_run.message}
            </div>
          )}
        </div>
        <div className="flex flex-col gap-1.5 shrink-0">
          <button
            onClick={() => runNow.mutate()}
            disabled={runNow.isPending}
            className="flex items-center gap-1 text-[10px] px-2 py-1 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-bright hover:bg-sc-border-strong disabled:opacity-50"
          >
            <Play size={10} /> Run now
          </button>
          <button
            onClick={() => setLogsOpen(!logsOpen)}
            className="flex items-center gap-1 text-[10px] px-2 py-1 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-secondary hover:bg-sc-border-strong"
          >
            {logsOpen ? <ChevronDown size={10} /> : <ChevronRight size={10} />} Log
          </button>
          {!job.scheduled && (
            <button
              onClick={() => rearm.mutate()}
              disabled={rearm.isPending}
              className="flex items-center gap-1 text-[10px] px-2 py-1 rounded bg-amber-700/30 border border-amber-700/50 text-amber-100 hover:bg-amber-700/50 disabled:opacity-50"
            >
              <RotateCw size={10} /> Re-arm
            </button>
          )}
        </div>
      </div>

      {logsOpen && (
        <div className="mt-3 border border-sc-border rounded bg-sc-bg/60">
          {logsLoading && <div className="px-3 py-2 text-[10px] text-sc-dim animate-pulse">Loading log entries…</div>}
          {!logsLoading && (logsData?.entries ?? []).length === 0 && (
            <div className="px-3 py-2 text-[10px] text-sc-meta italic">No log entries for this job yet.</div>
          )}
          {(logsData?.entries ?? []).map((e) => (
            <div key={e.id} className="px-3 py-1.5 border-t border-sc-border/60 first:border-t-0 flex gap-2 items-start text-[11px]">
              <span className={`uppercase font-mono text-[9px] w-10 shrink-0 ${LEVEL_TONE[e.level] ?? "text-sc-muted"}`}>{e.level}</span>
              <span className="text-sc-meta font-mono text-[9px] w-24 shrink-0">{formatDateTime(e.created_at)}</span>
              <span className="text-sc-text-secondary leading-relaxed break-words">{e.message}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function SystemSchedulesPanel() {
  const { data, isLoading } = useQuery({
    queryKey: ["system-schedules"],
    queryFn: () => apiFetch<{ jobs: SystemJobStatus[] }>("/v1/schedules/system"),
    refetchInterval: 30000,
  })

  const jobs = data?.jobs ?? []

  return (
    <div className="rounded-lg border border-sc-border bg-sc-surface/40 overflow-hidden">
      <div className="flex items-center justify-between px-4 py-2.5 border-b border-sc-border bg-sc-surface/60">
        <div className="flex items-center gap-2">
          <Cog size={14} className="text-sc-muted" />
          <h2 className="text-sm font-semibold text-sc-text-bright">System</h2>
          <span className="text-[10px] text-sc-dim">codebase-owned · cannot be edited</span>
        </div>
        {jobs.length > 0 && (
          <span className="text-[10px] text-sc-dim">{jobs.length} job{jobs.length === 1 ? "" : "s"}</span>
        )}
      </div>

      {isLoading && <div className="px-4 py-3 text-xs text-sc-dim animate-pulse">Loading system jobs…</div>}

      {!isLoading && jobs.length === 0 && (
        <div className="px-4 py-3 text-xs text-sc-dim italic">No system jobs registered.</div>
      )}

      <div className="divide-y divide-sc-border/60">
        {jobs.map((j) => <SystemJobRow key={j.jobId} job={j} />)}
      </div>
    </div>
  )
}

export default function Schedules() {
  const qc = useQueryClient()
  const [createOpen, setCreateOpen] = useState(false)
  const [editId, setEditId] = useState<string | null>(null)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Schedule | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [aiOpen, setAiOpen] = useState(false)
  // Seed the create modal with the AI-generated draft. The form
  // component reads `initial` once on mount, so the create modal is
  // closed + reopened after the draft lands to force a re-mount.
  const [aiDraft, setAiDraft] = useState<Partial<FormState> | null>(null)
  // List vs. calendar. Defaults to the list (management view); the choice is
  // remembered across visits. Key is versioned so the old calendar-default
  // value doesn't stick after the default flipped.
  const [view, setView] = useState<"list" | "calendar">(
    () => (typeof localStorage !== "undefined" && localStorage.getItem("sc_schedules_view_v2") === "calendar" ? "calendar" : "list"),
  )
  useEffect(() => {
    try { localStorage.setItem("sc_schedules_view_v2", view) } catch { /* ignore */ }
  }, [view])

  const { data, isLoading } = useQuery({
    queryKey: ["schedules"],
    queryFn: () => apiFetch<{ schedules: Schedule[] }>("/v1/schedules"),
    refetchInterval: 10000,
  })

  const { data: editingDetail } = useQuery({
    queryKey: ["schedule-edit", editId],
    queryFn: () => apiFetch<{ schedule: Schedule; recent_runs: RecentRun[] }>(`/v1/schedules/${editId}`),
    enabled: !!editId,
  })

  const { data: assistantsData } = useQuery({
    queryKey: ["assistants"],
    queryFn: () => apiFetch<{ assistants: AssistantListItem[] }>("/v1/assistants"),
  })

  const { data: projectsData } = useQuery({
    queryKey: ["projects"],
    queryFn: () => apiFetch<{ projects: ProjectListItem[] }>("/v1/projects"),
  })

  const formToBody = (form: FormState) => ({
    name: form.name,
    description: form.description || undefined,
    cron: form.cron,
    timezone: form.timezone,
    prompt: form.prompt,
    assistant_id: form.assistant_id || undefined,
    project_id: form.project_id || undefined,
    enabled: form.enabled,
  })

  const createMutation = useMutation({
    mutationFn: (form: FormState) => apiFetch("/v1/schedules", { method: "POST", body: JSON.stringify(formToBody(form)) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["schedules"] })
      setCreateOpen(false)
      setAiDraft(null)
      setFormError(null)
    },
    onError: (err) => setFormError(err instanceof Error ? err.message : String(err)),
  })

  const updateMutation = useMutation({
    mutationFn: ({ id, form }: { id: string; form: FormState }) =>
      apiFetch(`/v1/schedules/${id}`, { method: "PUT", body: JSON.stringify(formToBody(form)) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["schedules"] })
      qc.invalidateQueries({ queryKey: ["schedule-edit"] })
      setEditId(null)
      setFormError(null)
    },
    onError: (err) => setFormError(err instanceof Error ? err.message : String(err)),
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/schedules/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["schedules"] })
      setDeleteTarget(null)
    },
  })

  const enableMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/schedules/${id}/enable`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["schedules"] }),
  })

  const disableMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/schedules/${id}/disable`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["schedules"] }),
  })

  const runNowMutation = useMutation({
    mutationFn: (id: string) => apiFetch<{ ok: boolean; task_id: string }>(`/v1/schedules/${id}/run-now`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["schedules"] }),
  })

  useEffect(() => {
    if (createOpen || editId !== null) return
    setFormError(null)
  }, [createOpen, editId])

  if (isLoading) return <p className="text-sc-dim">Loading...</p>

  const schedules = data?.schedules ?? []
  const assistants = assistantsData?.assistants ?? []
  const projects = projectsData?.projects ?? []

  return (
    <div className="max-w-5xl space-y-4">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <Calendar size={20} className="text-sc-accent" />
          <h1 className="text-2xl font-bold text-white">Scheduled Tasks</h1>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center rounded-lg border border-sc-border-strong overflow-hidden mr-1">
            <button
              onClick={() => setView("list")}
              className={`flex items-center gap-1 px-2.5 py-1.5 text-xs ${view === "list" ? "bg-sc-accent text-white" : "text-sc-dim hover:bg-sc-elevated"}`}
            >
              <List size={14} /> List
            </button>
            <button
              onClick={() => setView("calendar")}
              className={`flex items-center gap-1 px-2.5 py-1.5 text-xs ${view === "calendar" ? "bg-sc-accent text-white" : "text-sc-dim hover:bg-sc-elevated"}`}
            >
              <CalendarDays size={14} /> Calendar
            </button>
          </div>
          <button
            onClick={() => setAiOpen(true)}
            title="Describe a scheduled task in plain English; AI fills in the form for you to review before it's saved."
            className="flex items-center gap-1 px-3 py-1.5 rounded bg-sc-accent text-white text-sm hover:bg-sc-accent-hover"
          >
            <Wand2 size={14} /> AI Generate
          </button>
        </div>
      </div>

      {view === "calendar" && <ScheduleCalendar onSelectUser={setDetailId} />}

      {view === "list" && (
      <>
      <div className="flex items-center gap-2 pt-2">
        <Calendar size={14} className="text-sc-dim" />
        <h2 className="text-sm font-semibold text-sc-text-bright">User schedules</h2>
        <span className="text-[10px] text-sc-dim">{schedules.length} entr{schedules.length === 1 ? "y" : "ies"}</span>
      </div>

      {schedules.length === 0 ? (
        <div className="p-8 text-center text-sc-dim border border-sc-border rounded-lg bg-sc-surface">
          <Calendar size={32} className="mx-auto mb-2 opacity-50" />
          <p>No schedules yet. Create one to fire prompts on a recurring schedule.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {schedules.map((s) => {
            const assistant = assistants.find((a) => a.id === s.assistant_id)
            return (
              <div key={s.id} className="p-4 rounded-lg border border-sc-border bg-sc-surface">
                <div className="flex items-start justify-between mb-2">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-base font-semibold text-white truncate">{s.name}</span>
                      <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                        s.enabled ? "bg-green-500/10 text-green-400" : "bg-sc-border-strong text-sc-muted"
                      }`}>
                        {s.enabled ? "ON" : "OFF"}
                      </span>
                      {s.workflow_id && (
                        <Link
                          to={`/workflows/${s.workflow_id}`}
                          title="Auto-managed by a workflow trigger node. Edit the workflow to change the schedule."
                          className="text-[10px] px-1.5 py-0.5 rounded font-medium bg-sc-accent/10 text-sc-accent hover:bg-sc-accent-hover/20"
                        >
                          Workflow
                        </Link>
                      )}
                      {s.widget_id && (
                        <Link
                          to="/widgets"
                          title="Runs a widget on this schedule. Manage it from the Widgets page."
                          className="text-[10px] px-1.5 py-0.5 rounded font-medium bg-[#4DD0E1]/10 text-[#4DD0E1] hover:bg-[#4DD0E1]/20"
                        >
                          Widget
                        </Link>
                      )}
                    </div>
                    {s.description && (
                      <p className="text-xs text-sc-dim line-clamp-1 mb-2">{s.description}</p>
                    )}
                    <div className="text-xs text-sc-muted mb-1" title={`${s.cron} · ${s.timezone}`}>{cronToEnglish(s.cron, s.timezone)}</div>
                    <div className="text-xs text-sc-dim">
                      Next: <span title={s.next_run_at ?? "-"} className="text-sc-text-secondary">{formatRelative(s.next_run_at)}</span>
                      {s.last_run_at && (
                        <> · Last: <span title={s.last_run_at} className="text-sc-text-secondary">{formatRelative(s.last_run_at)}</span></>
                      )}
                    </div>
                    <div className="text-xs text-sc-dim mt-1">
                      {s.run_count} run{s.run_count === 1 ? "" : "s"}
                      {assistant && <> · {assistant.slug}</>}
                    </div>
                  </div>
                  <div className="flex flex-col gap-1 ml-2">
                    {!s.widget_id && (
                      <button
                        onClick={() => {
                          setFormError(null)
                          setEditId(s.id)
                        }}
                        title="Edit"
                        className="text-sc-dim hover:text-sc-text-bright p-1"
                      >
                        <Pencil size={14} />
                      </button>
                    )}
                    <button
                      onClick={() => s.enabled ? disableMutation.mutate(s.id) : enableMutation.mutate(s.id)}
                      title={s.enabled ? "Disable" : "Enable"}
                      className={`p-1 ${s.enabled ? "text-sc-dim hover:text-yellow-400" : "text-sc-dim hover:text-green-400"}`}
                    >
                      <Power size={14} />
                    </button>
                    <button
                      onClick={() => runNowMutation.mutate(s.id)}
                      disabled={!s.enabled || runNowMutation.isPending}
                      aria-label="Run now" title="Run now"
                      className="text-sc-dim hover:text-sc-accent-hover p-1 disabled:opacity-30"
                    >
                      <Play size={14} />
                    </button>
                    <button
                      onClick={() => setDeleteTarget(s)}
                      aria-label="Delete" title="Delete"
                      className="text-sc-dim hover:text-red-400 p-1"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
                <button
                  onClick={() => setDetailId(s.id)}
                  className="text-xs text-sc-accent hover:underline mt-1"
                >
                  View recent runs
                </button>
              </div>
            )
          })}
        </div>
      )}

      <SystemSchedulesPanel />
      </>
      )}

      {createOpen && (
        <ScheduleForm
          mode="create"
          initial={aiDraft ?? {}}
          assistants={assistants}
          projects={projects}
          onCancel={() => { setCreateOpen(false); setAiDraft(null) }}
          onSubmit={(form) => createMutation.mutate(form)}
          submitting={createMutation.isPending}
          error={formError}
        />
      )}

      {aiOpen && (
        <AiGenerateModal
          onCancel={() => setAiOpen(false)}
          onAccept={(draft) => {
            setAiDraft(draft)
            setAiOpen(false)
            setFormError(null)
            setCreateOpen(true)
          }}
        />
      )}

      {editId && editingDetail && (
        <ScheduleForm
          mode="edit"
          initial={{
            name: editingDetail.schedule.name,
            description: editingDetail.schedule.description ?? "",
            cron: editingDetail.schedule.cron,
            timezone: editingDetail.schedule.timezone,
            prompt: editingDetail.schedule.prompt ?? "",
            assistant_id: editingDetail.schedule.assistant_id ?? "",
            project_id: editingDetail.schedule.project_id ?? "",
            enabled: editingDetail.schedule.enabled,
          }}
          assistants={assistants}
          projects={projects}
          onCancel={() => setEditId(null)}
          onSubmit={(form) => updateMutation.mutate({ id: editingDetail.schedule.id, form })}
          submitting={updateMutation.isPending}
          error={formError}
        />
      )}

      {detailId && <ScheduleDetail scheduleId={detailId} onClose={() => setDetailId(null)} />}

      {deleteTarget && (
        <ConfirmDelete
          name={deleteTarget.name}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => deleteMutation.mutate(deleteTarget.id)}
          pending={deleteMutation.isPending}
        />
      )}
    </div>
  )
}
