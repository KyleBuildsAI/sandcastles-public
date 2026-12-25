/**
 * Synthesizer - pending candidates UI.
 *
 * Lists workflow_candidates and project_candidates the synthesizer
 * agent has produced. Click a card to expand it, see the proposed
 * graph / scaffold, and approve / reject / reflect. Approval cascades
 * are handled server-side; this page just renders the result.
 *
 * Mirrors the AutoSkill candidates page pattern intentionally - same
 * three-panel layout (list | detail | actions) so users who already
 * use AutoSkill have nothing new to learn.
 */
import { useState, useMemo, Fragment } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { getSelectableModels } from "../lib/model-selection"
import {
  Sparkles, Workflow as WorkflowIcon, FolderTree, Loader2,
  Check, X as XIcon, AlertTriangle, RefreshCw, ArrowRight, Search, RotateCcw,
} from "../components/lucide"

interface WorkflowCandidate {
  id: string
  source_prompt: string
  summary: string
  proposed_name: string
  proposed_slug: string
  proposed_description: string | null
  nodes: unknown
  edges: unknown
  estimated_cost_min_usd: string | null
  estimated_cost_max_usd: string | null
  estimated_duration_seconds: number | null
  gap_report: unknown
  mock_execution_passed: boolean | null
  mock_execution_output?: unknown
  status: string
  created_at: string
}

interface ProjectCandidate {
  id: string
  source_prompt: string
  summary: string
  proposed_name: string
  proposed_slug: string
  proposed_description: string | null
  proposed_goals: unknown
  proposed_folder_path: string | null
  memory_seed: unknown
  child_workflow_candidate_ids: string[]
  recommended_skill_slugs: string[]
  estimated_cost_min_usd: string | null
  estimated_cost_max_usd: string | null
  estimated_duration_seconds: number | null
  gap_report: unknown
  status: string
  created_at: string
}

export default function Synthesizer() {
  const qc = useQueryClient()
  const [tab, setTab] = useState<"workflows" | "projects">("workflows")
  const [selected, setSelected] = useState<{ kind: "workflow" | "project"; id: string } | null>(null)
  const [statusFilter, setStatusFilter] = useState("pending")

  const { data: wfData, isLoading: wfLoading } = useQuery({
    queryKey: ["synth-workflow-candidates", statusFilter],
    queryFn: () => apiFetch<{ candidates: WorkflowCandidate[] }>(`/v1/synthesizer/candidates?status=${statusFilter}`),
  })
  const { data: pjData, isLoading: pjLoading } = useQuery({
    queryKey: ["synth-project-candidates"],
    queryFn: () => apiFetch<{ candidates: ProjectCandidate[] }>("/v1/synthesizer/project-candidates"),
  })

  const approve = useMutation({
    mutationFn: (args: { kind: "workflow" | "project"; id: string }) => {
      const url = args.kind === "workflow"
        ? `/v1/synthesizer/candidates/${args.id}/approve`
        : `/v1/synthesizer/project-candidates/${args.id}/approve`
      return apiFetch(url, { method: "POST" })
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["synth-workflow-candidates"] })
      qc.invalidateQueries({ queryKey: ["synth-project-candidates"] })
      qc.invalidateQueries({ queryKey: ["workflows"] })
      qc.invalidateQueries({ queryKey: ["projects"] })
      setSelected(null)
    },
  })

  const reject = useMutation({
    mutationFn: (args: { kind: "workflow" | "project"; id: string; reason: string }) => {
      const url = args.kind === "workflow"
        ? `/v1/synthesizer/candidates/${args.id}/reject`
        : `/v1/synthesizer/project-candidates/${args.id}/reject`
      return apiFetch(url, { method: "POST", body: JSON.stringify({ reason: args.reason }) })
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["synth-workflow-candidates"] })
      qc.invalidateQueries({ queryKey: ["synth-project-candidates"] })
      setSelected(null)
    },
  })

  const [genModel, setGenModel] = useState("")
  const [search, setSearch] = useState("")
  const { data: modelsData } = useQuery({
    queryKey: ["models-synth"],
    queryFn: () => apiFetch<{ models: Array<{ name: string; tier: string; provider: string; enabled: boolean; favorited?: boolean; health_status?: string | null }> }>("/v1/models"),
  })
  const synthModels = useMemo(
    () => getSelectableModels(modelsData?.models ?? [], { excludeDisabled: true, excludeUnhealthy: true }),
    [modelsData],
  )

  const [genPrompt, setGenPrompt] = useState("")
  const [genError, setGenError] = useState<string | null>(null)
  const generate = useMutation({
    mutationFn: (prompt: string) =>
      apiFetch<{ candidate_id: string; mock_passed: boolean | null; gap_count: number }>(
        "/v1/synthesizer/generate",
        { method: "POST", body: JSON.stringify({ prompt, model: genModel || undefined }) },
      ),
    onSuccess: (data) => {
      setGenError(null)
      setGenPrompt("")
      qc.invalidateQueries({ queryKey: ["synth-workflow-candidates"] })
      setTab("workflows")
      setSelected({ kind: "workflow", id: data.candidate_id })
    },
    onError: (e) => setGenError(e instanceof Error ? e.message : String(e)),
  })

  const wfList = wfData?.candidates ?? []
  const pjList = pjData?.candidates ?? []
  const q = search.trim().toLowerCase()
  const matchesSearch = (c: { proposed_name: string; summary: string; source_prompt: string }) =>
    !q || `${c.proposed_name} ${c.summary} ${c.source_prompt}`.toLowerCase().includes(q)
  const wfShown = wfList.filter(matchesSearch)
  const pjShown = pjList.filter(matchesSearch)

  const selectedCard = selected
    ? selected.kind === "workflow"
      ? wfList.find((c) => c.id === selected.id)
      : pjList.find((c) => c.id === selected.id)
    : null

  return (
    <div className="p-6 max-w-6xl mx-auto text-sc-text-bright">
      <div className="flex items-center gap-3 mb-2">
        <Sparkles size={20} className="text-purple-400" />
        <h1 className="text-xl font-semibold">Synthesizer</h1>
      </div>
      <p className="text-sm text-sc-dim mb-4">
        Describe a task and the synthesizer composes a workflow from your live palette, validates it, and queues it below. Review, then approve to materialize it as a real workflow or project - or reject with feedback.
      </p>

      {/* Generate a draft from a natural-language task - previously only
          reachable by asking the chat agent. */}
      <div className="bg-sc-surface border border-sc-border rounded-lg p-3 mb-5">
        <label className="text-xs text-sc-dim mb-1.5 inline-flex items-center gap-1.5">
          <Sparkles size={13} className="text-purple-400" /> Generate a workflow draft from a task
        </label>
        <textarea
          value={genPrompt}
          onChange={(e) => setGenPrompt(e.target.value)}
          rows={2}
          maxLength={4000}
          placeholder="e.g. Every morning, summarize my unread emails and post the digest to Discord."
          className="w-full bg-sc-bg border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright placeholder:text-sc-dim resize-y focus:outline-none focus:border-purple-500/50"
        />
        {genError && <div className="text-xs text-sc-error mt-1.5">{genError}</div>}
        <div className="flex items-center justify-between gap-3 mt-2">
          <span className="text-[10px] text-sc-meta leading-snug hidden sm:block">Composes a graph from your live palette (agents, tools, skills, models), mock-validates topology + slugs, then queues it for approval.</span>
          <div className="flex items-center gap-2 shrink-0 ml-auto">
            <select
              value={genModel}
              onChange={(e) => setGenModel(e.target.value)}
              title="Model that composes the draft"
              className="bg-sc-bg border border-sc-border-strong rounded px-2 py-1.5 text-[11px] text-sc-text-secondary max-w-[150px]"
            >
              <option value="">Auto model</option>
              {synthModels.map((m) => <option key={m.name} value={m.name}>{m.name}</option>)}
            </select>
            <button
              onClick={() => { if (genPrompt.trim().length >= 3) generate.mutate(genPrompt.trim()) }}
              disabled={generate.isPending || genPrompt.trim().length < 3}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded bg-purple-600 hover:bg-purple-500 text-white text-xs font-medium disabled:opacity-50"
            >
              {generate.isPending ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
              {generate.isPending ? "Synthesizing…" : "Generate"}
            </button>
          </div>
        </div>
      </div>

      <div className="flex gap-1 mb-4 border-b border-sc-border">
        <button
          onClick={() => { setTab("workflows"); setSelected(null) }}
          className={`px-4 py-2 text-sm border-b-2 transition-colors ${
            tab === "workflows"
              ? "text-white border-purple-500"
              : "text-sc-muted border-transparent hover:text-sc-text-bright"
          }`}
        >
          <WorkflowIcon size={14} className="inline mr-1.5 -mt-0.5" />
          Workflow drafts ({wfList.length})
        </button>
        <button
          onClick={() => { setTab("projects"); setSelected(null) }}
          className={`px-4 py-2 text-sm border-b-2 transition-colors ${
            tab === "projects"
              ? "text-white border-purple-500"
              : "text-sc-muted border-transparent hover:text-sc-text-bright"
          }`}
        >
          <FolderTree size={14} className="inline mr-1.5 -mt-0.5" />
          Project drafts ({pjList.length})
        </button>
        {tab === "workflows" && (
          <select
            value={statusFilter}
            onChange={(e) => { setStatusFilter(e.target.value); setSelected(null) }}
            title="Filter by lifecycle status"
            className="ml-auto self-center mb-1 bg-sc-surface border border-sc-border rounded px-2 py-1 text-[11px] text-sc-text-secondary"
          >
            <option value="pending">Pending</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
            <option value="all">All</option>
          </select>
        )}
      </div>

      <div className="grid md:grid-cols-[280px_1fr] gap-4">
        {/* List */}
        <div className="space-y-2">
          {(tab === "workflows" ? wfList.length : pjList.length) > 0 && (
            <div className="relative">
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-sc-dim" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search drafts…"
                className="w-full bg-sc-surface border border-sc-border rounded pl-8 pr-3 py-1.5 text-xs text-sc-text-bright placeholder:text-sc-dim focus:outline-none focus:border-purple-500/50"
              />
            </div>
          )}
          {(tab === "workflows" ? wfLoading : pjLoading) && (
            <div className="text-xs text-sc-dim px-3 py-4">Loading…</div>
          )}
          {tab === "workflows" && !wfLoading && wfList.length === 0 && (
            <EmptyState icon={<WorkflowIcon size={24} className="text-sc-meta" />} text="No workflow drafts yet. Use Generate above, or ask the synthesizer agent in chat." />
          )}
          {tab === "projects" && !pjLoading && pjList.length === 0 && (
            <EmptyState icon={<FolderTree size={24} className="text-sc-meta" />} text="No project drafts yet. Ask the synthesizer agent to scaffold a project." />
          )}
          {tab === "workflows" && wfList.length > 0 && wfShown.length === 0 && (
            <div className="text-xs text-sc-dim px-3 py-4">No workflow drafts match "{search}".</div>
          )}
          {tab === "projects" && pjList.length > 0 && pjShown.length === 0 && (
            <div className="text-xs text-sc-dim px-3 py-4">No project drafts match "{search}".</div>
          )}
          {tab === "workflows" && wfShown.map((c) => (
            <CandidateCard
              key={c.id}
              title={c.proposed_name}
              subtitle={c.summary}
              meta={`${nodeCount(c.nodes)} nodes · ${edgeCount(c.edges)} edges`}
              status={c.status}
              mockPassed={c.mock_execution_passed}
              gapCount={Array.isArray(c.gap_report) ? c.gap_report.length : 0}
              selected={selected?.kind === "workflow" && selected.id === c.id}
              onClick={() => setSelected({ kind: "workflow", id: c.id })}
            />
          ))}
          {tab === "projects" && pjShown.map((c) => (
            <CandidateCard
              key={c.id}
              title={c.proposed_name}
              subtitle={c.summary}
              meta={`${(Array.isArray(c.proposed_goals) ? c.proposed_goals.length : 0)} goals · ${c.child_workflow_candidate_ids.length} workflows`}
              status={c.status}
              mockPassed={null}
              gapCount={Array.isArray(c.gap_report) ? c.gap_report.length : 0}
              selected={selected?.kind === "project" && selected.id === c.id}
              onClick={() => setSelected({ kind: "project", id: c.id })}
            />
          ))}
        </div>

        {/* Detail */}
        <div className="bg-sc-surface border border-sc-border rounded-lg p-4 min-h-[300px]">
          {!selectedCard && (
            <div className="text-xs text-sc-dim italic">Pick a draft on the left to see what the synthesizer proposed.</div>
          )}
          {selectedCard && selected && (
            <DetailPanel
              kind={selected.kind}
              candidate={selectedCard}
              onApprove={() => approve.mutate({ kind: selected.kind, id: selected.id })}
              onReject={(reason) => reject.mutate({ kind: selected.kind, id: selected.id, reason })}
              onRegenerate={() => generate.mutate(selectedCard.source_prompt)}
              regenerating={generate.isPending}
              busy={approve.isPending || reject.isPending}
            />
          )}
        </div>
      </div>
    </div>
  )
}

function EmptyState({ icon, text }: { icon: React.ReactNode; text: string }) {
  return (
    <div className="bg-sc-surface border border-sc-border rounded-lg p-8 text-center">
      <div className="flex justify-center mb-2">{icon}</div>
      <div className="text-xs text-sc-dim leading-snug">{text}</div>
    </div>
  )
}

function CandidateCard({ title, subtitle, meta, status, mockPassed, gapCount, selected, onClick }: {
  title: string
  subtitle: string
  meta: string
  status: string
  mockPassed: boolean | null
  gapCount: number
  selected: boolean
  onClick: () => void
}) {
  return (
    <button
      onClick={onClick}
      className={`w-full text-left p-3 rounded-lg border transition-colors ${
        selected
          ? "bg-purple-500/10 border-purple-500/60"
          : "bg-sc-surface border-sc-border hover:border-sc-meta"
      }`}
    >
      <div className="text-sm font-medium text-white truncate">{title}</div>
      <div className="text-xs text-sc-muted line-clamp-2 leading-snug mt-0.5">{subtitle}</div>
      <div className="flex items-center gap-2 mt-2 text-[10px] text-sc-dim">
        <span>{meta}</span>
        {mockPassed === true && (
          <span className="inline-flex items-center gap-0.5 text-emerald-400"><Check size={10} /> mock passed</span>
        )}
        {mockPassed === false && (
          <span className="inline-flex items-center gap-0.5 text-red-400"><XIcon size={10} /> mock failed</span>
        )}
        {gapCount > 0 && (
          <span className="inline-flex items-center gap-0.5 text-amber-400"><AlertTriangle size={10} /> {gapCount} gap{gapCount > 1 ? "s" : ""}</span>
        )}
        <span className="ml-auto text-sc-meta capitalize">{status.replace(/_/g, " ")}</span>
      </div>
    </button>
  )
}

interface CommonCandidate {
  id: string
  source_prompt: string
  summary: string
  proposed_name: string
  proposed_slug: string
  proposed_description: string | null
  status: string
  created_at: string
}

function DetailPanel({ kind, candidate, onApprove, onReject, onRegenerate, regenerating, busy }: {
  kind: "workflow" | "project"
  candidate: CommonCandidate & Partial<WorkflowCandidate> & Partial<ProjectCandidate>
  onApprove: () => void
  onReject: (reason: string) => void
  onRegenerate: () => void
  regenerating: boolean
  busy: boolean
}) {
  const [reflectOpen, setReflectOpen] = useState(false)
  const [reflectText, setReflectText] = useState<string | null>(null)
  const [reflectBusy, setReflectBusy] = useState(false)
  const [rejectReason, setRejectReason] = useState("")
  const [rejectMode, setRejectMode] = useState(false)

  const runReflect = async () => {
    setReflectOpen(true); setReflectBusy(true); setReflectText(null)
    try {
      const r = await apiFetch<{ critique: string }>(
        `/v1/synthesizer/candidates/${candidate.id}/reflect`,
        { method: "POST", body: JSON.stringify({ kind }) },
      )
      setReflectText(r.critique)
    } catch (e) {
      setReflectText(`Reflect failed: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setReflectBusy(false)
    }
  }

  const rec = reflectText ? parseRec(reflectText) : null

  return (
    <div className="space-y-4 text-sm">
      <div>
        <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-1">Source prompt</div>
        <div className="bg-sc-bg border border-sc-border rounded p-2 text-xs text-sc-text-secondary whitespace-pre-wrap leading-snug">
          {candidate.source_prompt}
        </div>
      </div>
      <div>
        <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-1">Summary</div>
        <div className="text-xs text-sc-text-secondary leading-snug">{candidate.summary}</div>
      </div>
      <div className="grid grid-cols-2 gap-3 text-xs">
        <div>
          <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-0.5">Name</div>
          <div className="text-sc-text-secondary">{candidate.proposed_name}</div>
        </div>
        <div>
          <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-0.5">Slug</div>
          <div className="text-sc-text-secondary font-mono">{candidate.proposed_slug}</div>
        </div>
      </div>

      {kind === "workflow" && (
        <div>
          <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-1">Graph ({nodeCount(candidate.nodes)} nodes, {edgeCount(candidate.edges)} edges)</div>
          <GraphPreview nodes={candidate.nodes} />
          <details className="mt-1.5">
            <summary className="text-[10px] text-sc-meta cursor-pointer hover:text-sc-dim">Raw JSON</summary>
            <pre className="mt-1 bg-sc-bg border border-sc-border rounded p-2 text-[10px] text-sc-text-secondary max-h-48 overflow-auto whitespace-pre-wrap break-all">
              {JSON.stringify({ nodes: candidate.nodes, edges: candidate.edges }, null, 2)}
            </pre>
          </details>
        </div>
      )}

      {kind === "workflow" && (
        <div className="grid grid-cols-3 gap-3 text-xs">
          <div>
            <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-0.5">Est. cost</div>
            <div className="text-sc-text-secondary">{fmtCostRange(candidate.estimated_cost_min_usd, candidate.estimated_cost_max_usd)}</div>
          </div>
          <div>
            <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-0.5">Est. duration</div>
            <div className="text-sc-text-secondary">{fmtDuration(candidate.estimated_duration_seconds)}</div>
          </div>
          <div>
            <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-0.5">Mock run</div>
            <div className={candidate.mock_execution_passed === true ? "text-emerald-400" : candidate.mock_execution_passed === false ? "text-red-400" : "text-sc-meta"}>
              {candidate.mock_execution_passed === true ? "passed" : candidate.mock_execution_passed === false ? "failed" : "not run"}
            </div>
          </div>
        </div>
      )}

      {kind === "workflow" && mockIssues(candidate.mock_execution_output).length > 0 && (
        <div>
          <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-1">Validation ({mockIssues(candidate.mock_execution_output).length})</div>
          <ul className="text-[11px] space-y-0.5 leading-snug">
            {mockIssues(candidate.mock_execution_output).slice(0, 8).map((iss, i) => (
              <li key={i} className={iss.severity === "error" ? "text-red-300" : "text-amber-300"}>• {iss.message}</li>
            ))}
          </ul>
        </div>
      )}

      {kind === "project" && (
        <>
          <div>
            <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-1">Goals</div>
            <ul className="text-xs text-sc-text-secondary list-disc pl-5 leading-snug">
              {((candidate.proposed_goals as string[] | undefined) ?? []).map((g, i) => <li key={i}>{g}</li>)}
              {(((candidate.proposed_goals as string[] | undefined) ?? []).length === 0) && <li className="text-sc-meta list-none">none</li>}
            </ul>
          </div>
          <div className="grid grid-cols-2 gap-3 text-xs">
            <div>
              <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-0.5">Folder path</div>
              <div className="text-sc-text-secondary font-mono">{candidate.proposed_folder_path ?? "(none)"}</div>
            </div>
            <div>
              <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-0.5">Child workflows</div>
              <div className="text-sc-text-secondary">{candidate.child_workflow_candidate_ids?.length ?? 0}</div>
            </div>
          </div>
          {Array.isArray(candidate.memory_seed) && candidate.memory_seed.length > 0 && (
            <div>
              <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-1">Memory seed ({candidate.memory_seed.length})</div>
              <ul className="text-[11px] text-sc-text-secondary leading-snug">
                {(candidate.memory_seed as Array<{ subject: string; predicate: string; object: string }>).map((f, i) => (
                  <li key={i}>{f.subject} <span className="text-sc-dim">{f.predicate}</span> {f.object}</li>
                ))}
              </ul>
            </div>
          )}
          {(candidate.recommended_skill_slugs?.length ?? 0) > 0 && (
            <div>
              <div className="text-[10px] text-sc-dim uppercase tracking-wide mb-1">Recommended skills</div>
              <div className="text-xs text-sc-text-secondary font-mono">{candidate.recommended_skill_slugs?.join(", ")}</div>
            </div>
          )}
        </>
      )}

      {Array.isArray(candidate.gap_report) && candidate.gap_report.length > 0 && (
        <div>
          <div className="text-[10px] text-amber-400 uppercase tracking-wide mb-1 inline-flex items-center gap-1">
            <AlertTriangle size={10} /> Gaps ({candidate.gap_report.length})
          </div>
          <pre className="bg-amber-950/20 border border-amber-700/40 rounded p-2 text-[10px] text-amber-100 max-h-32 overflow-auto whitespace-pre-wrap break-all">
            {JSON.stringify(candidate.gap_report, null, 2)}
          </pre>
        </div>
      )}

      {/* Reflect */}
      {reflectOpen && (
        <div className="bg-purple-500/5 border border-purple-500/30 rounded p-2">
          <div className="text-[10px] text-purple-300 uppercase tracking-wide mb-1 inline-flex items-center gap-1">
            <Sparkles size={10} /> Reflect
            {reflectBusy && <Loader2 size={10} className="animate-spin" />}
            {rec && <span className={`ml-1 px-1.5 py-0.5 rounded text-[9px] font-semibold ${rec === "approve" ? "bg-emerald-500/20 text-emerald-300" : rec === "reject" ? "bg-red-500/20 text-red-300" : "bg-amber-500/20 text-amber-300"}`}>{rec}</span>}
          </div>
          <div className="text-xs text-sc-text-bright whitespace-pre-wrap leading-snug">
            {reflectText ?? (reflectBusy ? "Asking the synthesizer to critique its own draft…" : "")}
          </div>
        </div>
      )}

      {/* Actions */}
      <div className="flex gap-2 pt-2 border-t border-sc-border">
        <button
          onClick={onApprove}
          disabled={busy}
          className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-xs disabled:opacity-50"
        >
          {busy ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
          Approve
        </button>
        {!rejectMode && (
          <button
            onClick={() => setRejectMode(true)}
            disabled={busy}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright text-xs disabled:opacity-50"
          >
            <XIcon size={12} />
            Reject
          </button>
        )}
        <button
          onClick={runReflect}
          disabled={busy || reflectBusy}
          title="Ask the synthesizer to critique its own draft"
          className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded bg-purple-600/80 hover:bg-purple-500 text-white text-xs disabled:opacity-50"
        >
          {reflectBusy ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
          Reflect
        </button>
        {kind === "workflow" && (
          <button
            onClick={onRegenerate}
            disabled={busy || regenerating}
            title="Re-synthesize a fresh draft from the same prompt"
            className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright text-xs disabled:opacity-50"
          >
            {regenerating ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />}
            Regenerate
          </button>
        )}
      </div>

      {rejectMode && (
        <div className="space-y-2">
          <textarea
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            placeholder="Why are you rejecting this? (Helps tune future drafts.)"
            rows={2}
            className="w-full bg-sc-bg border border-sc-border-strong rounded px-2 py-1.5 text-xs text-sc-text-bright"
          />
          <div className="flex gap-2">
            <button
              onClick={() => onReject(rejectReason)}
              disabled={busy}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded bg-red-600 hover:bg-red-500 text-white text-xs disabled:opacity-50"
            >
              Confirm reject
            </button>
            <button
              onClick={() => { setRejectMode(false); setRejectReason("") }}
              disabled={busy}
              className="px-3 py-1.5 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-secondary text-xs disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function nodeCount(v: unknown): number {
  if (Array.isArray(v)) return v.length
  if (typeof v === "string") { try { const p = JSON.parse(v); return Array.isArray(p) ? p.length : 0 } catch { return 0 } }
  return 0
}
function edgeCount(v: unknown): number { return nodeCount(v) }

function fmtCostRange(min: string | null | undefined, max: string | null | undefined): string {
  const lo = min == null ? null : Number(min)
  const hi = max == null ? null : Number(max)
  if (lo == null && hi == null) return "-"
  if (lo != null && hi != null) return lo === hi ? `$${lo.toFixed(4)}` : `$${lo.toFixed(4)}-$${hi.toFixed(4)}`
  return `~$${((lo ?? hi) as number).toFixed(4)}`
}

function fmtDuration(s: number | null | undefined): string {
  if (s == null) return "-"
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60), rem = s % 60
  return rem ? `${m}m ${rem}s` : `${m}m`
}

interface MockIssueLite { severity: "error" | "warning"; message: string }
/** Flatten a stored mock_execution_output blob into a simple issue list. */
function mockIssues(v: unknown): MockIssueLite[] {
  let obj = v
  if (typeof v === "string") { try { obj = JSON.parse(v) } catch { return [] } }
  if (!obj || typeof obj !== "object") return []
  const o = obj as { errors?: unknown; warnings?: unknown }
  const norm = (arr: unknown, sev: "error" | "warning"): MockIssueLite[] =>
    Array.isArray(arr) ? arr.map((x) => ({ severity: sev, message: String((x as { message?: unknown })?.message ?? x) })) : []
  return [...norm(o.errors, "error"), ...norm(o.warnings, "warning")]
}

/** Pull the "Recommendation: <approve|edit|reject>" verdict out of a reflect critique. */
function parseRec(text: string): "approve" | "edit" | "reject" | null {
  const m = /recommendation:\s*\**\s*(approve|edit|reject)/i.exec(text)
  return m ? (m[1].toLowerCase() as "approve" | "edit" | "reject") : null
}

function asArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v
  if (typeof v === "string") { try { const p = JSON.parse(v); return Array.isArray(p) ? p : [] } catch { return [] } }
  return []
}

const NODE_TONE: Record<string, string> = {
  trigger: "bg-emerald-400", model: "bg-purple-400", output: "bg-sky-400",
  logic: "bg-amber-400", io: "bg-cyan-400", assistant: "bg-pink-400",
  agent: "bg-indigo-400", tool: "bg-orange-400", mcp: "bg-teal-400", skill: "bg-lime-400",
}

/** Compact left-to-right visual of the proposed graph - a readable
 *  alternative to the raw JSON. Nodes are ordered by their x position
 *  (the synthesizer lays them out left-to-right) and coloured by type. */
function GraphPreview({ nodes }: { nodes: unknown }) {
  const ns = (asArray(nodes) as Array<{ id?: string; type?: string; position?: { x?: number }; data?: { label?: string; entitySlug?: string } }>)
    .slice()
    .sort((a, b) => (a.position?.x ?? 0) - (b.position?.x ?? 0))
  if (ns.length === 0) return <div className="text-xs text-sc-meta">Empty graph.</div>
  return (
    <div className="flex items-center gap-1.5 flex-wrap bg-sc-bg border border-sc-border rounded p-2">
      {ns.map((n, i) => (
        <Fragment key={n.id ?? i}>
          <div className="inline-flex items-center gap-1.5 px-2 py-1 rounded border border-sc-border bg-sc-surface">
            <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${NODE_TONE[n.type ?? ""] ?? "bg-sc-meta"}`} />
            <span className="text-[11px] text-sc-text-secondary">{n.data?.label || n.type || "node"}</span>
            {n.data?.entitySlug && <span className="text-[9px] text-sc-meta font-mono">{n.data.entitySlug}</span>}
          </div>
          {i < ns.length - 1 && <ArrowRight size={11} className="text-sc-dim shrink-0" />}
        </Fragment>
      ))}
    </div>
  )
}
