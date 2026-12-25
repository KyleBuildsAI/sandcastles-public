import { useState, useEffect } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { Blocks, Sparkles, Maximize2, Minimize2, FileCode2, Trash2, Loader2, History, CheckCircle2, XCircle, Clock, Archive, ArchiveRestore } from "../components/lucide"
import LoadingOrEmpty from "../components/LoadingOrEmpty"
import WidgetFrame from "../components/WidgetFrame"
import WidgetModelPicker from "../components/WidgetModelPicker"
import WidgetStudio, { type StudioSeed } from "../components/WidgetStudio"
import ScheduleBuilder from "../components/widgets/ScheduleBuilder"

interface WidgetListItem {
  id: string
  name: string
  slug: string
  description: string | null
  tier: "A" | "B" | "C"
  enabled: boolean
  archived_at: string | null
  project_id: string | null
  updated_at: string
}

interface WidgetRevision {
  id: string
  source_prompt: string | null
  status: string
  test_passed: boolean | null
  name: string
  created_at: string
}

// Safety net for any raw model/gateway error that reaches the UI (the API also
// humanizes these, but network + other failures surface here too).
function friendlyWidgetError(raw: string): string {
  const s = raw.toLowerCase()
  if (s.includes("unsupportedparams") || s.includes("tool calling without") || s.includes("modify_params"))
    return "The selected model can't build widgets. Switch Model to “Auto”, or pick a Claude or GPT model, and try again."
  if (s.includes("rate limit") || s.includes("429")) return "The model provider is busy (rate limited). Give it a moment and try again."
  if (s.includes("timeout") || s.includes("timed out")) return "The model took too long. Try again, or pick a faster model."
  if (s.includes("invalid model") || s.includes("model not found") || s.includes("fallbacks=none"))
    return "That model isn't available right now. Switch Model to “Auto” or choose another."
  if (s.includes("failed to fetch") || s.includes("networkerror")) return "Couldn't reach the server. Check your connection and try again."
  if (raw.length <= 160 && !raw.includes("{") && !raw.includes("litellm")) return raw
  return "Something went wrong building the widget. Please try again, or switch the model."
}

interface WidgetDetail extends WidgetListItem {
  ui_html: string
  manifest: { capabilities?: Array<{ tool: string }>; behavior?: { instructions?: string; model?: string } } & Record<string, unknown>
  state: Record<string, unknown>
  privileged_approved?: string[]
}

interface SelfTestResult {
  check: string
  pass: boolean
  reason: string
}

interface WidgetCandidate {
  id: string
  name: string
  slug: string
  description: string | null
  tier: "A" | "B" | "C"
  status: string
  test_passed: boolean | null
  test_results: SelfTestResult[]
  source_prompt: string | null
  created_at: string
}

interface WidgetCandidateDetail extends WidgetCandidate {
  ui_html: string
  rendered_html: string
  initial_state: Record<string, unknown>
  rejection_reason: string | null
  privileged_capabilities?: string[]
}

export default function Widgets() {
  const qc = useQueryClient()
  const [selected, setSelected] = useState<string | null>(null)
  const [selectedCandidate, setSelectedCandidate] = useState<string | null>(null)
  // Active vs Archived list view. Archived widgets are hidden from the default
  // grid but preserved and restorable (see /v1/widgets?archived=true).
  const [showArchived, setShowArchived] = useState(false)
  const [studio, setStudio] = useState<{ seed: StudioSeed | null } | null>(null)
  const [prompt, setPrompt] = useState("")
  const [authoringModel, setAuthoringModel] = useState<string | null>(null)
  const [runResult, setRunResult] = useState<string | null>(null)
  const [showSchedule, setShowSchedule] = useState(false)
  const [cron, setCron] = useState("0 8 * * *")
  const [scheduleMsg, setScheduleMsg] = useState<string | null>(null)
  const [authorizePriv, setAuthorizePriv] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [reviseInstructions, setReviseInstructions] = useState("")
  const [reviseModel, setReviseModel] = useState<string | null>(null)
  const [reviseMsg, setReviseMsg] = useState<string | null>(null)
  const [reviseErr, setReviseErr] = useState(false)
  const [showRevHistory, setShowRevHistory] = useState(false)
  // Delete flow: a modal that requires typing "confirm" to proceed.
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleteText, setDeleteText] = useState("")

  // While the widget viewer is fullscreen, Escape exits. The listener is bound
  // only while active and torn down on toggle/unmount.
  useEffect(() => {
    if (!isFullscreen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setIsFullscreen(false) }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [isFullscreen])

  const { data, isLoading } = useQuery({
    queryKey: ["widgets", showArchived ? "archived" : "active"],
    queryFn: () =>
      apiFetch<{ widgets: WidgetListItem[] }>(`/v1/widgets${showArchived ? "?archived=true" : ""}`),
  })
  const widgets = data?.widgets ?? []

  // Fetch the rendered detail so {{state.x}} placeholders in ui_html are filled
  // with the widget's live Postgres state (server-side, HTML-escaped).
  const { data: detail } = useQuery({
    queryKey: ["widget", selected],
    queryFn: () => apiFetch<WidgetDetail>(`/v1/widgets/${selected}/render`),
    enabled: selected !== null,
  })

  const { data: candData } = useQuery({
    queryKey: ["widget-candidates"],
    queryFn: () => apiFetch<{ candidates: WidgetCandidate[] }>("/v1/widgets/candidates?status=pending_review"),
  })
  const candidates = candData?.candidates ?? []

  // Revision history for the selected widget (every revise draft that targeted
  // it, newest first). Refreshes right after a new revision is drafted.
  const { data: revisionsData } = useQuery({
    queryKey: ["widget-revisions", selected],
    queryFn: () => apiFetch<{ version: number; revisions: WidgetRevision[] }>(`/v1/widgets/${selected}/revisions`),
    enabled: selected !== null,
  })
  const revisions = revisionsData?.revisions ?? []

  const { data: candDetail } = useQuery({
    queryKey: ["widget-candidate", selectedCandidate],
    queryFn: () => apiFetch<WidgetCandidateDetail>(`/v1/widgets/candidates/${selectedCandidate}`),
    enabled: selectedCandidate !== null,
  })

  const synthesize = useMutation({
    mutationFn: (p: string) =>
      apiFetch<{ candidate_id: string; test_passed: boolean }>("/v1/widgets/synthesize", {
        method: "POST",
        body: JSON.stringify({ prompt: p, model: authoringModel ?? undefined }),
      }),
    onSuccess: (res) => {
      setPrompt("")
      qc.invalidateQueries({ queryKey: ["widget-candidates"] })
      setSelectedCandidate(res.candidate_id)
    },
  })

  const approve = useMutation({
    mutationFn: (vars: { id: string; approvePrivileged: boolean }) =>
      apiFetch<{ slug: string }>(`/v1/widgets/candidates/${vars.id}/approve`, {
        method: "POST",
        body: JSON.stringify({ approve_privileged: vars.approvePrivileged }),
      }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["widgets"] })
      qc.invalidateQueries({ queryKey: ["widget-candidates"] })
      setSelectedCandidate(null)
      setAuthorizePriv(false)
      setSelected(res.slug)
    },
  })

  const reject = useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ status: string }>(`/v1/widgets/candidates/${id}/reject`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["widget-candidates"] })
      setSelectedCandidate(null)
    },
  })

  const run = useMutation({
    mutationFn: (slug: string) =>
      apiFetch<{ success: boolean; result: string }>(`/v1/widgets/${slug}/invoke`, {
        method: "POST",
        body: JSON.stringify({ input: {} }),
      }),
    onSuccess: (res, slug) => {
      setRunResult(res.result || "Done.")
      qc.invalidateQueries({ queryKey: ["widget", slug] })
    },
    onError: (err) => {
      setRunResult(`Error: ${(err as Error).message}`)
    },
  })

  const schedule = useMutation({
    mutationFn: (vars: { widget_id: string; name: string; cron: string }) =>
      apiFetch<{ id: string; next_run_at: string | null }>("/v1/schedules", {
        method: "POST",
        body: JSON.stringify({ name: vars.name, cron: vars.cron, timezone: "America/Los_Angeles", widget_id: vars.widget_id }),
      }),
    onSuccess: (res) => {
      setShowSchedule(false)
      setScheduleMsg(`Scheduled${res.next_run_at ? ` - next run ${new Date(res.next_run_at).toLocaleString()}` : ""}.`)
    },
    onError: (err) => setScheduleMsg(`Error: ${(err as Error).message}`),
  })

  // Runtime model: a single-field read-modify-write of manifest.behavior.model.
  // Sends ONLY manifest, so the partial PUT preserves the stored raw ui_html
  // (the detail query returns the /render-interpolated copy, which must never be
  // written back). Only meaningful for agentic widgets, so the control is gated
  // on behavior.instructions below; coerceManifest also drops behavior without it.
  const saveModel = useMutation({
    mutationFn: (model: string | null) => {
      if (!detail) return Promise.reject(new Error("no widget loaded"))
      const next = structuredClone(detail.manifest ?? {}) as Record<string, unknown>
      const behavior = { ...((next.behavior as Record<string, unknown>) ?? {}) }
      if (model === null) delete behavior.model
      else behavior.model = model
      next.behavior = behavior
      return apiFetch(`/v1/widgets/${detail.slug}`, {
        method: "PUT",
        body: JSON.stringify({ manifest: next }),
      })
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["widget", selected] })
    },
  })

  // Revise an existing widget by instruction. The backend (3a) creates a
  // kind='revise' candidate that flows through the SAME candidate-approval UI,
  // so on success we just invalidate the candidates query and point the user at
  // Pending review. Approving it overwrites the widget in place (slug preserved).
  const revise = useMutation({
    mutationFn: (instructions: string) => {
      if (!detail) return Promise.reject(new Error("no widget loaded"))
      return apiFetch<{ candidate_id: string; test_passed: boolean }>(`/v1/widgets/${detail.slug}/revise`, {
        method: "POST",
        body: JSON.stringify({ instructions, model: reviseModel ?? undefined }),
      })
    },
    onSuccess: () => {
      setReviseInstructions("")
      setReviseErr(false)
      qc.invalidateQueries({ queryKey: ["widget-candidates"] })
      qc.invalidateQueries({ queryKey: ["widget-revisions"] })
      setReviseMsg("Revision drafted. Review and approve it in Pending review.")
    },
    onError: (err) => { setReviseErr(true); setReviseMsg(friendlyWidgetError((err as Error).message)) },
  })

  const deleteWidget = useMutation({
    mutationFn: () => {
      if (!detail) return Promise.reject(new Error("no widget loaded"))
      return apiFetch<{ ok: boolean }>(`/v1/widgets/${detail.slug}`, { method: "DELETE" })
    },
    onSuccess: () => {
      setConfirmingDelete(false)
      setDeleteText("")
      setSelected(null)
      qc.invalidateQueries({ queryKey: ["widgets"] })
    },
    onError: (err) => setReviseMsg(`Delete failed: ${(err as Error).message}`),
  })
  const deleteReady = deleteText.trim().toLowerCase() === "confirm"

  // Archive / restore: a reversible shelve that keeps the widget and its tool.
  const archiveWidget = useMutation({
    mutationFn: (vars: { slug: string; archived: boolean }) =>
      apiFetch(`/v1/widgets/${vars.slug}/${vars.archived ? "archive" : "unarchive"}`, { method: "POST" }),
    onSuccess: (_res, vars) => {
      qc.invalidateQueries({ queryKey: ["widgets"] })
      qc.invalidateQueries({ queryKey: ["widget", vars.slug] })
    },
    onError: (err) => setReviseMsg(`Archive failed: ${(err as Error).message}`),
  })

  const failedChecks = candDetail?.test_results?.filter((t) => !t.pass) ?? []

  return (
    <div className="p-6 max-w-6xl mx-auto">
      <div className="flex items-center gap-3 mb-6">
        <Blocks className="w-6 h-6 text-sc-accent" />
        <div>
          <h1 className="text-xl font-semibold text-sc-text">Widgets</h1>
          <p className="text-sm text-sc-muted">
            AI-authored mini-apps with their own UI, state, and tools.
          </p>
        </div>
        <button
          onClick={() => setStudio({ seed: null })}
          className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-sc-border-strong text-sm text-sc-text-secondary hover:text-sc-text hover:border-sc-dim"
          title="Hand-author a widget: raw HTML editor, sandboxed live preview, console capture"
        >
          <FileCode2 size={15} /> Studio
        </button>
      </div>

      {/* Create with AI */}
      <div className="mb-6 rounded-lg border border-sc-border bg-sc-bg-raised p-4">
        <label className="flex items-center gap-2 text-sm font-semibold text-sc-text mb-2">
          <Sparkles className="w-4 h-4 text-sc-accent" /> Create with AI
        </label>
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="Describe a widget, e.g. a daily habit tracker with a streak counter"
          rows={2}
          className="w-full rounded-md bg-sc-surface border border-sc-border px-3 py-2 text-sm text-sc-text placeholder:text-sc-meta focus:outline-none focus:border-sc-accent resize-none"
        />
        <div className="flex items-center gap-2 mt-2">
          <label htmlFor="widget-author-model" className="text-xs text-sc-muted">Model</label>
          <WidgetModelPicker id="widget-author-model" value={authoringModel} onChange={setAuthoringModel} />
        </div>
        <div className="flex items-center justify-between mt-2">
          <span className="text-xs">
            {synthesize.isError ? (
              <span className="text-[#F87171]">{(synthesize.error as Error).message}</span>
            ) : (
              <span className="text-sc-dim">Generates a Tier A widget for your review.</span>
            )}
          </span>
          <button
            onClick={() => prompt.trim() && synthesize.mutate(prompt.trim())}
            disabled={synthesize.isPending || prompt.trim() === ""}
            className="px-3 py-1.5 rounded-md bg-sc-accent text-white text-sm font-medium hover:opacity-90 disabled:opacity-50"
          >
            {synthesize.isPending ? "Generating..." : "Generate"}
          </button>
        </div>
      </div>

      {/* Pending candidates */}
      {(candidates.length > 0 || synthesize.isPending) && (
        <div className="mb-6 rounded-lg border border-sc-border bg-sc-bg-raised p-4">
          <h2 className="text-sm font-semibold text-sc-text mb-3">
            Pending review{candidates.length > 0 && <span className="text-sc-dim"> ({candidates.length})</span>}
          </h2>
          {synthesize.isPending && (
            <p className="text-xs text-sc-muted animate-pulse mb-3">Generating and self-testing widget...</p>
          )}
          <div className="grid grid-cols-1 md:grid-cols-[260px_1fr] gap-4">
            <div className="space-y-2">
              {candidates.map((c) => (
                <button
                  key={c.id}
                  onClick={() => { setSelectedCandidate(c.id); setAuthorizePriv(false) }}
                  className={`w-full text-left rounded-lg border px-3 py-2 transition ${
                    selectedCandidate === c.id
                      ? "border-sc-accent bg-sc-surface"
                      : "border-sc-border hover:border-sc-border-strong"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-sc-text truncate">{c.name}</span>
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${
                        c.test_passed
                          ? "bg-[#7FE3A5]/15 text-[#7FE3A5]"
                          : "bg-[#F87171]/15 text-[#F87171]"
                      }`}
                    >
                      {c.test_passed ? "tests ok" : "review"}
                    </span>
                  </div>
                  {c.description && <p className="text-xs text-sc-muted mt-1 line-clamp-2">{c.description}</p>}
                </button>
              ))}
            </div>
            <div>
              {candDetail ? (
                <div className="space-y-3">
                  <WidgetFrame uiHtml={candDetail.rendered_html} title={candDetail.name} />
                  {(candDetail.privileged_capabilities?.length ?? 0) > 0 && (
                    <div className="rounded-md border border-amber-500/30 bg-amber-500/10 p-2 space-y-1">
                      <p className="text-xs text-amber-300">
                        This widget can use privileged tools: {candDetail.privileged_capabilities!.join(", ")}.
                      </p>
                      <label className="flex items-center gap-2 text-xs text-amber-200">
                        <input type="checkbox" checked={authorizePriv} onChange={(e) => setAuthorizePriv(e.target.checked)} />
                        Authorize these capabilities (otherwise they stay inert).
                      </label>
                    </div>
                  )}
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => approve.mutate({ id: candDetail.id, approvePrivileged: authorizePriv })}
                      disabled={approve.isPending}
                      className="px-3 py-1.5 rounded-md bg-[#7FE3A5] text-sc-bg text-sm font-medium hover:opacity-90 disabled:opacity-50"
                    >
                      {approve.isPending ? "Approving..." : "Approve"}
                    </button>
                    <button
                      onClick={() => reject.mutate(candDetail.id)}
                      disabled={reject.isPending}
                      className="px-3 py-1.5 rounded-md border border-sc-border-strong text-sc-muted text-sm hover:text-sc-text disabled:opacity-50"
                    >
                      Reject
                    </button>
                    <code className="ml-auto text-xs text-sc-dim">widget_{candDetail.slug}</code>
                  </div>
                  {approve.isError && (
                    <p className="text-xs text-[#F87171]">{(approve.error as Error).message}</p>
                  )}
                  {failedChecks.length > 0 && (
                    <ul className="text-xs text-[#F87171] space-y-0.5">
                      {failedChecks.map((t) => (
                        <li key={t.check}>
                          {t.check}: {t.reason}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : (
                <div className="h-full min-h-[200px] flex items-center justify-center text-sm text-sc-dim border border-dashed border-sc-border rounded-lg">
                  Select a candidate to preview and approve.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Live widgets */}
      <div className="grid grid-cols-1 md:grid-cols-[280px_1fr] gap-6">
        <div className="space-y-2">
          <div className="flex items-center gap-1 text-xs">
            <button
              type="button"
              onClick={() => { setShowArchived(false); setSelected(null) }}
              className={`px-2 py-1 rounded border ${!showArchived ? "bg-sc-surface text-sc-text border-sc-accent" : "text-sc-muted hover:text-sc-text border-transparent"}`}
            >
              Active
            </button>
            <button
              type="button"
              onClick={() => { setShowArchived(true); setSelected(null) }}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded border ${showArchived ? "bg-sc-surface text-sc-text border-sc-accent" : "text-sc-muted hover:text-sc-text border-transparent"}`}
            >
              <Archive size={12} /> Archived
            </button>
          </div>
          <LoadingOrEmpty isLoading={isLoading} isEmpty={widgets.length === 0} emptyMessage={showArchived ? "No archived widgets." : "No widgets yet."}>
            {widgets.map((w) => (
              <button
                key={w.id}
                onClick={() => { setSelected(w.slug); setRunResult(null); setScheduleMsg(null); setShowSchedule(false); setReviseInstructions(""); setReviseMsg(null) }}
                className={`w-full text-left rounded-lg border px-3 py-2 transition ${
                  selected === w.slug
                    ? "border-sc-accent bg-sc-surface"
                    : "border-sc-border bg-sc-bg-raised hover:border-sc-border-strong"
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium text-sc-text">{w.name}</span>
                  <span className="text-[10px] uppercase tracking-wide text-sc-dim">Tier {w.tier}</span>
                </div>
                {w.description && <p className="text-xs text-sc-muted mt-1 line-clamp-2">{w.description}</p>}
              </button>
            ))}
          </LoadingOrEmpty>
        </div>

        <div className="min-h-[60vh]">
          {detail ? (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <h2 className="text-base font-medium text-sc-text truncate">{detail.name}</h2>
                  {detail.archived_at && (
                    <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-sc-elevated text-sc-muted border border-sc-border">Archived</span>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <code className="text-xs text-sc-dim">widget_{detail.slug}</code>
                  {detail.archived_at ? (
                    <button
                      type="button"
                      onClick={() => archiveWidget.mutate({ slug: detail.slug, archived: false })}
                      disabled={archiveWidget.isPending}
                      title="Restore this widget to the active grid"
                      className="flex items-center gap-1 px-2 py-1 rounded text-xs text-sc-muted hover:text-sc-text hover:bg-sc-hover border border-sc-border disabled:opacity-50"
                    >
                      <ArchiveRestore size={13} /> Restore
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => archiveWidget.mutate({ slug: detail.slug, archived: true })}
                      disabled={archiveWidget.isPending}
                      title="Archive this widget - hide it from the grid, keep it, restore anytime"
                      className="flex items-center gap-1 px-2 py-1 rounded text-xs text-sc-muted hover:text-sc-text hover:bg-sc-hover border border-sc-border disabled:opacity-50"
                    >
                      <Archive size={13} /> Archive
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => { setConfirmingDelete(true); setDeleteText("") }}
                    title="Delete widget"
                    className="flex items-center gap-1 px-2 py-1 rounded text-xs text-sc-muted hover:text-red-300 hover:bg-red-500/10 border border-sc-border"
                  >
                    <Trash2 size={13} /> Delete
                  </button>
                </div>
              </div>
              {(detail.manifest?.behavior?.instructions || (detail.manifest?.capabilities?.length ?? 0) > 0) && (
                <div className="flex items-center flex-wrap gap-1.5">
                  {detail.manifest?.behavior?.instructions && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-sc-accent/15 text-sc-accent">agentic</span>
                  )}
                  {(detail.manifest?.capabilities ?? []).map((c) => {
                    const granted = detail.privileged_approved?.includes(c.tool)
                    return (
                      <span
                        key={c.tool}
                        className={`text-[10px] px-1.5 py-0.5 rounded ${granted ? "bg-amber-500/15 text-amber-300" : "bg-sc-elevated text-sc-muted"}`}
                      >
                        {granted ? "🛡 " : ""}{c.tool}
                      </span>
                    )
                  })}
                </div>
              )}
              {detail.manifest?.behavior?.instructions && (
                <div className="flex items-center gap-2">
                  <label htmlFor="widget-runtime-model" className="text-xs text-sc-muted">Runtime model</label>
                  <WidgetModelPicker
                    id="widget-runtime-model"
                    value={detail.manifest?.behavior?.model ?? null}
                    onChange={(m) => saveModel.mutate(m)}
                    disabled={saveModel.isPending}
                  />
                  {saveModel.isPending && <span className="text-xs text-sc-dim">Saving...</span>}
                  {saveModel.isSuccess && !saveModel.isPending && <span className="text-xs text-[#7FE3A5]">Saved</span>}
                </div>
              )}
              <div className={isFullscreen ? "fixed inset-0 z-50 bg-sc-bg flex flex-col p-2" : "relative"}>
                <button
                  type="button"
                  onClick={() => setIsFullscreen((v) => !v)}
                  aria-label="Toggle fullscreen"
                  className="absolute top-2 right-2 z-[60] bg-sc-elevated border border-sc-border text-sc-muted rounded p-1.5 hover:text-sc-text"
                >
                  {isFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                </button>
                {detail.tier === "C" ? (
                  // Tier C: interactive page served at /v1/widgets/c/<slug>, run in a
                  // null-origin scripts-enabled iframe (no allow-same-origin, so it
                  // cannot read the dashboard's auth). key forces reload on switch.
                  <iframe
                    key={detail.slug}
                    title={detail.name}
                    src={`/v1/widgets/c/${detail.slug}`}
                    sandbox="allow-scripts"
                    referrerPolicy="no-referrer"
                    className={isFullscreen ? "w-full flex-1 bg-sc-bg-raised border border-sc-border rounded-lg block" : "w-full h-[60vh] bg-sc-bg-raised border border-sc-border rounded-lg block"}
                  />
                ) : (
                  <WidgetFrame uiHtml={detail.ui_html} title={detail.name} className={isFullscreen ? "w-full flex-1 bg-sc-bg-raised border border-sc-border rounded-lg block" : undefined} />
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => run.mutate(detail.slug)}
                  disabled={run.isPending}
                  className="px-3 py-1.5 rounded-md bg-sc-accent text-white text-sm font-medium hover:opacity-90 disabled:opacity-50"
                >
                  {run.isPending ? "Running..." : "Run"}
                </button>
                <button
                  onClick={() => setStudio({
                    seed: {
                      slug: detail.slug,
                      name: detail.name,
                      description: detail.description,
                      tier: detail.tier,
                      ui_html: detail.ui_html,
                      manifest: detail.manifest as Record<string, unknown>,
                    },
                  })}
                  className="px-3 py-1.5 rounded-md border border-sc-border-strong text-sc-muted text-sm hover:text-sc-text inline-flex items-center gap-1.5"
                  title="Open this widget's raw HTML in the Studio"
                >
                  <FileCode2 size={14} /> Edit in Studio
                </button>
                <button
                  onClick={() => { setShowSchedule((s) => !s); setScheduleMsg(null) }}
                  className="px-3 py-1.5 rounded-md border border-sc-border-strong text-sc-muted text-sm hover:text-sc-text"
                >
                  Schedule
                </button>
                <span className="text-xs text-sc-dim">Invoke now, or schedule recurring runs.</span>
              </div>
              {showSchedule && (
                <div className="rounded-md border border-sc-border bg-sc-bg-raised p-3 space-y-2.5">
                  <ScheduleBuilder onChange={setCron} />
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => schedule.mutate({ widget_id: detail.id, name: `${detail.name} refresh`, cron })}
                      disabled={schedule.isPending}
                      className="px-2.5 py-1 rounded-md bg-[#7FE3A5] text-sc-bg text-xs font-medium hover:opacity-90 disabled:opacity-50"
                    >
                      {schedule.isPending ? "..." : "Create schedule"}
                    </button>
                    <span className="text-[10px] text-sc-dim">How often to refresh; agentic widgets cost per run.</span>
                  </div>
                </div>
              )}
              {scheduleMsg && <p className="text-xs text-[#7FE3A5]">{scheduleMsg}</p>}
              {runResult && (
                <p className="text-xs text-sc-muted whitespace-pre-wrap border border-sc-border rounded-md p-2 bg-sc-bg-raised">{runResult}</p>
              )}
              <div className="border-t border-sc-border pt-3 space-y-2">
                <label htmlFor="widget-revise" className="text-sm font-medium text-sc-text flex items-center gap-1.5">
                  <Sparkles size={13} className="text-sc-accent" /> Revise this widget
                </label>
                <textarea
                  id="widget-revise"
                  value={reviseInstructions}
                  onChange={(e) => setReviseInstructions(e.target.value)}
                  placeholder="Describe a change, e.g. add a reset button"
                  rows={2}
                  disabled={revise.isPending}
                  className="w-full rounded-md bg-sc-elevated border border-sc-border px-3 py-2 text-sm text-sc-text placeholder:text-sc-meta focus:outline-none focus:border-sc-accent resize-none"
                />
                <div className="flex items-center gap-2 flex-wrap">
                  <label htmlFor="widget-revise-model" className="text-xs text-sc-muted">Model</label>
                  <WidgetModelPicker id="widget-revise-model" value={reviseModel} onChange={setReviseModel} disabled={revise.isPending} />
                  <button
                    type="button"
                    onClick={() => reviseInstructions.trim() && revise.mutate(reviseInstructions.trim())}
                    disabled={revise.isPending || reviseInstructions.trim() === ""}
                    className="ml-auto px-3 py-1.5 rounded-md bg-sc-accent text-white text-sm font-medium hover:opacity-90 disabled:opacity-50 inline-flex items-center gap-1.5"
                  >
                    {revise.isPending ? <><Loader2 size={14} className="animate-spin" /> Revising…</> : <><Sparkles size={14} /> Revise</>}
                  </button>
                </div>

                {/* Working animation - a full build can take up to a minute, so
                    show live progress instead of a frozen button. */}
                {revise.isPending && (
                  <div className="flex items-center gap-2 rounded-md border border-sc-accent/30 bg-sc-accent/5 px-3 py-2 text-xs text-sc-text">
                    <Loader2 size={14} className="animate-spin text-sc-accent shrink-0" />
                    <span>Building your revision and testing it… this can take up to a minute.</span>
                    <span className="ml-auto flex gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-sc-accent animate-bounce" style={{ animationDelay: "0ms" }} />
                      <span className="w-1.5 h-1.5 rounded-full bg-sc-accent animate-bounce" style={{ animationDelay: "150ms" }} />
                      <span className="w-1.5 h-1.5 rounded-full bg-sc-accent animate-bounce" style={{ animationDelay: "300ms" }} />
                    </span>
                  </div>
                )}

                {reviseMsg && !revise.isPending && (
                  <p className={`text-xs ${reviseErr ? "text-sc-error" : "text-[#7FE3A5]"}`}>{reviseMsg}</p>
                )}

                {/* Revision history */}
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => setShowRevHistory((v) => !v)}
                    className="flex items-center gap-1.5 text-xs text-sc-muted hover:text-sc-text"
                  >
                    <History size={12} /> Revision history{revisions.length ? ` (${revisions.length})` : ""}
                    {revisionsData?.version ? <span className="text-sc-dim">· v{revisionsData.version}</span> : null}
                  </button>
                  {showRevHistory && (
                    <div className="mt-2 space-y-1.5">
                      {revisions.length === 0 ? (
                        <p className="text-xs text-sc-dim">No revisions yet. Describe a change above to draft the first one.</p>
                      ) : revisions.map((r) => {
                        const badge = r.status === "approved"
                          ? { icon: CheckCircle2, cls: "text-[#7FE3A5]", label: "applied" }
                          : r.status === "rejected"
                          ? { icon: XCircle, cls: "text-sc-error", label: "rejected" }
                          : { icon: Clock, cls: "text-amber-400", label: "pending review" }
                        return (
                          <div key={r.id} className="flex items-start gap-2 text-xs border-t border-sc-border/50 pt-1.5 first:border-t-0 first:pt-0">
                            <badge.icon size={12} className={`${badge.cls} mt-0.5 shrink-0`} />
                            <span className="min-w-0 flex-1 text-sc-text">{r.source_prompt || r.name}</span>
                            <span className={`shrink-0 ${badge.cls}`}>{badge.label}</span>
                            <span className="shrink-0 text-sc-dim">{new Date(r.created_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="h-full flex items-center justify-center text-sm text-sc-dim border border-dashed border-sc-border rounded-lg">
              Select a widget to preview its UI.
            </div>
          )}
        </div>
      </div>
      {studio && <WidgetStudio seed={studio.seed} onClose={() => setStudio(null)} />}

      {/* Delete confirmation - requires typing the word "confirm". */}
      {confirmingDelete && detail && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
          onClick={() => { if (!deleteWidget.isPending) setConfirmingDelete(false) }}
        >
          <div
            className="w-full max-w-md rounded-xl border border-sc-border-strong bg-sc-bg-raised p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-base font-semibold text-sc-text mb-1 flex items-center gap-2">
              <Trash2 size={16} className="text-red-400" /> Delete "{detail.name}"?
            </h3>
            <p className="text-sm text-sc-muted mb-3 leading-relaxed">
              This removes the widget and disables its invocation tool. To confirm, type <span className="font-mono font-semibold text-sc-text">confirm</span> below.
            </p>
            <input
              autoFocus
              value={deleteText}
              onChange={(e) => setDeleteText(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && deleteReady && !deleteWidget.isPending) deleteWidget.mutate() }}
              placeholder="confirm"
              aria-label="Type confirm to delete"
              className="w-full bg-sc-bg border border-sc-border rounded px-2.5 py-2 text-sm text-sc-text mb-3 placeholder:text-sc-dim focus:outline-none focus:border-sc-border-strong"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmingDelete(false)}
                disabled={deleteWidget.isPending}
                className="px-3 py-1.5 rounded text-sm text-sc-muted hover:text-sc-text hover:bg-sc-hover disabled:opacity-40"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => deleteWidget.mutate()}
                disabled={!deleteReady || deleteWidget.isPending}
                className="px-3 py-1.5 rounded text-sm bg-red-600 hover:bg-red-700 disabled:opacity-40 disabled:hover:bg-red-600 text-white font-medium"
              >
                {deleteWidget.isPending ? "Deleting…" : "Delete widget"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
