import { useState, useEffect, useMemo } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { Search, X, Pencil, Trash2, FileText, Plus, Archive, ArchiveRestore, Link as LinkIcon, Sparkles, Star, Check, Loader2, RefreshCw, Shield, ShieldAlert, ShieldCheck, AlertTriangle } from "../components/lucide"
import LoadingOrEmpty from "../components/LoadingOrEmpty"

interface Skill {
  slug: string
  name: string
  description: string
  category: string | null
  required_tools: string[]
  version: number
  enabled?: boolean
}

interface SkillDetail extends Skill {
  instructions: string
  model_tier: string
  examples: Array<{ input: string; output: string }>
  file_path: string | null
}

interface ToolItem {
  name: string
  description: string
  enabled: boolean
}

interface SkillCandidate {
  id: string
  name: string
  slug: string
  description: string
  source_url: string
  stars: number
  category: string | null
  status: string
  scan_risk: "safe" | "caution" | "dangerous" | null
  scan_findings: Array<{ source: string; issue: string; excerpt?: string }>
  scanned_at: string | null
}

interface FormState {
  name: string
  slug: string
  description: string
  category: string
  model_tier: "any" | "fast" | "balanced" | "frontier"
  required_tools: string[]
  instructions: string
  examples: Array<{ input: string; output: string }>
  enabled: boolean
}

const emptyForm: FormState = {
  name: "",
  slug: "",
  description: "",
  category: "",
  model_tier: "any",
  required_tools: [],
  instructions: "",
  examples: [],
  enabled: true,
}

const COMMON_CATEGORIES = ["code", "research", "writing", "data", "communication", "general"]

// Build a YAML preview client-side for live display in the form.
// This doesn't need to match js-yaml byte-for-byte, just be readable.
function buildYamlPreview(form: FormState): string {
  const lines: string[] = []
  lines.push(`name: ${form.name}`)
  lines.push(`slug: ${form.slug}`)
  lines.push(`description: ${form.description}`)
  if (form.category) lines.push(`category: ${form.category}`)
  lines.push(`model_tier: ${form.model_tier}`)
  if (form.required_tools.length > 0) {
    lines.push(`required_tools:`)
    for (const t of form.required_tools) lines.push(`  - ${t}`)
  } else {
    lines.push(`required_tools: []`)
  }
  if (form.instructions.includes("\n")) {
    lines.push(`instructions: |-`)
    for (const line of form.instructions.split("\n")) lines.push(`  ${line}`)
  } else {
    lines.push(`instructions: ${form.instructions}`)
  }
  if (form.examples.length > 0) {
    lines.push(`examples:`)
    for (const ex of form.examples) {
      lines.push(`  - input: ${ex.input}`)
      lines.push(`    output: ${ex.output}`)
    }
  }
  if (form.enabled === false) {
    lines.push(`enabled: false`)
  }
  return lines.join("\n")
}

function YamlPreview({ yaml }: { yaml: string }) {
  return (
    <pre className="p-3 rounded bg-sc-bg border border-sc-border text-xs text-sc-text-secondary font-mono whitespace-pre-wrap overflow-y-auto h-full">
      {yaml}
    </pre>
  )
}

function SkillForm({
  mode,
  initial,
  tools,
  onCancel,
  onSubmit,
  submitting,
  error,
}: {
  mode: "create" | "edit"
  initial: Partial<FormState>
  tools: ToolItem[]
  onCancel: () => void
  onSubmit: (form: FormState) => void
  submitting: boolean
  error: string | null
}) {
  const [form, setForm] = useState<FormState>({ ...emptyForm, ...initial })
  const [toolPick, setToolPick] = useState("")

  const update = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }))

  const yamlPreview = useMemo(() => buildYamlPreview(form), [form])

  const addTool = () => {
    if (toolPick && !form.required_tools.includes(toolPick)) {
      update("required_tools", [...form.required_tools, toolPick])
    }
    setToolPick("")
  }

  const removeTool = (t: string) => update("required_tools", form.required_tools.filter((x) => x !== t))

  const addExample = () => update("examples", [...form.examples, { input: "", output: "" }])
  const removeExample = (i: number) => update("examples", form.examples.filter((_, idx) => idx !== i))
  const updateExample = (i: number, field: "input" | "output", value: string) => {
    update("examples", form.examples.map((ex, idx) => idx === i ? { ...ex, [field]: value } : ex))
  }

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4 overflow-y-auto" onClick={onCancel}>
      <div
        className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-6xl w-full max-h-[92vh] overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between p-4 border-b border-sc-border">
          <h2 className="text-lg font-bold text-white">{mode === "create" ? "Create Skill" : `Edit ${form.name}`}</h2>
          <button onClick={onCancel} className="text-sc-dim hover:text-white"><X size={18} /></button>
        </div>

        <div className="flex-1 overflow-hidden grid grid-cols-1 lg:grid-cols-2">
          {/* Form */}
          <div className="overflow-y-auto p-4 space-y-3 border-r border-sc-border">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-sc-dim block mb-1">Name</label>
                <input
                  value={form.name}
                  onChange={(e) => update("name", e.target.value)}
                  placeholder="Strategy Doc"
                  className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
                />
              </div>
              <div>
                <label className="text-xs text-sc-dim block mb-1">
                  Slug {mode === "edit" && <span className="text-sc-meta">(immutable)</span>}
                </label>
                <input
                  value={form.slug}
                  onChange={(e) => update("slug", e.target.value)}
                  placeholder="strategy-doc"
                  disabled={mode === "edit"}
                  className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright font-mono disabled:opacity-50"
                />
              </div>
            </div>

            <div>
              <label className="text-xs text-sc-dim block mb-1">Description</label>
              <textarea
                value={form.description}
                onChange={(e) => update("description", e.target.value)}
                rows={2}
                placeholder="One-line description of what this skill does"
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-sc-dim block mb-1">Category</label>
                <input
                  value={form.category}
                  onChange={(e) => update("category", e.target.value)}
                  list="category-suggestions"
                  placeholder="optional"
                  className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
                />
                <datalist id="category-suggestions">
                  {COMMON_CATEGORIES.map((c) => <option key={c} value={c} />)}
                </datalist>
              </div>
              <div>
                <label className="text-xs text-sc-dim block mb-1">Model Tier</label>
                <div className="flex gap-2 text-xs text-sc-text-secondary pt-2">
                  {(["any", "fast", "balanced", "frontier"] as const).map((t) => (
                    <label key={t} className="flex items-center gap-1">
                      <input
                        type="radio"
                        name="model_tier"
                        value={t}
                        checked={form.model_tier === t}
                        onChange={() => update("model_tier", t)}
                      />
                      {t}
                    </label>
                  ))}
                </div>
              </div>
            </div>

            <div>
              <label className="text-xs text-sc-dim block mb-1">Required Tools</label>
              <div className="flex gap-2 mb-2">
                <select
                  value={toolPick}
                  onChange={(e) => setToolPick(e.target.value)}
                  className="flex-1 bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
                >
                  <option value="">-- pick a tool --</option>
                  {tools
                    .filter((t) => t.enabled && !form.required_tools.includes(t.name))
                    .map((t) => (
                      <option key={t.name} value={t.name}>{t.name}</option>
                    ))}
                </select>
                <button
                  type="button"
                  onClick={addTool}
                  disabled={!toolPick}
                  className="px-3 py-2 rounded bg-sc-elevated text-sm text-sc-text-secondary hover:bg-sc-border-strong disabled:opacity-50"
                >
                  Add
                </button>
              </div>
              <div className="flex flex-wrap gap-1">
                {form.required_tools.map((t) => (
                  <span key={t} className="flex items-center gap-1 px-2 py-1 rounded bg-sc-accent/20 text-sc-accent text-xs">
                    {t}
                    <button onClick={() => removeTool(t)} className="hover:text-red-400">
                      <X size={10} />
                    </button>
                  </span>
                ))}
              </div>
            </div>

            <div>
              <label className="text-xs text-sc-dim block mb-1">Instructions ({form.instructions.length} chars)</label>
              <textarea
                value={form.instructions}
                onChange={(e) => update("instructions", e.target.value)}
                rows={12}
                placeholder="You are a..."
                className="w-full bg-sc-bg border border-sc-border-strong rounded px-3 py-2 text-xs text-sc-text-bright font-mono"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs text-sc-dim">Examples</label>
                <button
                  type="button"
                  onClick={addExample}
                  className="text-xs text-sc-accent hover:text-sc-accent-hover"
                >
                  + Add example
                </button>
              </div>
              {form.examples.map((ex, i) => (
                <div key={i} className="border border-sc-border rounded p-2 mb-2 space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] text-sc-dim">Example {i + 1}</span>
                    <button onClick={() => removeExample(i)} className="text-sc-dim hover:text-red-400">
                      <X size={12} />
                    </button>
                  </div>
                  <input
                    value={ex.input}
                    onChange={(e) => updateExample(i, "input", e.target.value)}
                    placeholder="Input"
                    className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
                  />
                  <input
                    value={ex.output}
                    onChange={(e) => updateExample(i, "output", e.target.value)}
                    placeholder="Output"
                    className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1 text-xs text-sc-text-bright"
                  />
                </div>
              ))}
            </div>

            <div className="flex items-center gap-2 pt-2">
              <input
                id="skill-enabled"
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => update("enabled", e.target.checked)}
                className="w-4 h-4 accent-sc-accent"
              />
              <label htmlFor="skill-enabled" className="text-sm text-sc-text-secondary">
                Enabled <span className="text-sc-dim text-xs">(disabled skills are hidden from the active list but kept on disk)</span>
              </label>
            </div>

            {error && (
              <div className="p-2 rounded bg-red-500/10 border border-red-500/30 text-xs text-red-400">{error}</div>
            )}
          </div>

          {/* Live YAML preview */}
          <div className="overflow-y-auto p-4 bg-sc-bg">
            <div className="text-xs text-sc-dim mb-2">YAML Preview</div>
            <YamlPreview yaml={yamlPreview} />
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

function ConfirmDelete({ name, onCancel, onConfirm, pending }: { name: string; onCancel: () => void; onConfirm: () => void; pending: boolean }) {
  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onCancel}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-md w-full p-6" onClick={(e) => e.stopPropagation()}>
        <h2 className="text-lg font-bold text-white mb-2">Delete skill '{name}'?</h2>
        <p className="text-sm text-sc-muted mb-4">
          This will remove the YAML file from disk and the database entry. This cannot be undone.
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

function YamlViewer({ skill, onClose }: { skill: SkillDetail; onClose: () => void }) {
  const yaml = useMemo(() => buildYamlPreview({
    name: skill.name,
    slug: skill.slug,
    description: skill.description,
    category: skill.category ?? "",
    model_tier: (skill.model_tier ?? "any") as "any" | "fast" | "balanced" | "frontier",
    required_tools: skill.required_tools,
    instructions: skill.instructions,
    examples: skill.examples ?? [],
    enabled: skill.enabled ?? true,
  }), [skill])

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-3xl w-full max-h-[80vh] overflow-hidden flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between p-4 border-b border-sc-border">
          <div>
            <h2 className="text-lg font-bold text-white">{skill.name}</h2>
            <p className="text-xs text-sc-dim font-mono">{skill.file_path ?? `${skill.slug}.yaml`}</p>
          </div>
          <button onClick={onClose} className="text-sc-dim hover:text-white"><X size={18} /></button>
        </div>
        <div className="flex-1 overflow-y-auto p-4 bg-sc-bg">
          <YamlPreview yaml={yaml} />
        </div>
      </div>
    </div>
  )
}

export default function Skills() {
  const qc = useQueryClient()
  const [search, setSearch] = useState("")
  const [categoryFilter, setCategoryFilter] = useState<string>("all")
  const [debouncedSearch, setDebouncedSearch] = useState("")
  const [showDisabled, setShowDisabled] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importUrl, setImportUrl] = useState("")
  const [importError, setImportError] = useState<string | null>(null)
  const [editSlug, setEditSlug] = useState<string | null>(null)
  const [viewerSkill, setViewerSkill] = useState<SkillDetail | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Skill | null>(null)
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300)
    return () => clearTimeout(t)
  }, [search])

  const { data: allSkills, isLoading: skillsLoading } = useQuery({
    queryKey: ["skills", showDisabled],
    queryFn: () => apiFetch<{ skills: Skill[] }>(`/v1/skills${showDisabled ? "?include_disabled=true" : ""}`),
  })

  const { data: searchResults } = useQuery({
    queryKey: ["skills-search", debouncedSearch, showDisabled],
    queryFn: () => apiFetch<{ results: Skill[] }>(
      `/v1/skills/search?q=${encodeURIComponent(debouncedSearch)}${showDisabled ? "&include_disabled=true" : ""}`
    ),
    enabled: debouncedSearch.length > 1,
  })

  const { data: editingDetail } = useQuery({
    queryKey: ["skill-detail", editSlug],
    queryFn: () => apiFetch<SkillDetail>(`/v1/skills/${editSlug}`),
    enabled: !!editSlug,
  })

  const { data: toolsData } = useQuery({
    queryKey: ["tools"],
    queryFn: () => apiFetch<{ tools: ToolItem[] }>("/v1/tools"),
  })

  const createMutation = useMutation({
    mutationFn: (form: FormState) =>
      apiFetch("/v1/skills", {
        method: "POST",
        body: JSON.stringify({
          ...form,
          category: form.category || undefined,
        }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["skills"] })
      setCreateOpen(false)
      setFormError(null)
    },
    onError: (err) => setFormError(err instanceof Error ? err.message : String(err)),
  })

  // Import a skill from a link - the low-friction "just paste a URL" path.
  const importMut = useMutation({
    mutationFn: (url: string) =>
      apiFetch<{ slug: string; name: string }>("/v1/skills/import-url", { method: "POST", body: JSON.stringify({ url }) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["skills"] })
      setImportOpen(false)
      setImportUrl("")
      setImportError(null)
    },
    onError: (err) => setImportError(err instanceof Error ? err.message : String(err)),
  })

  const updateMutation = useMutation({
    mutationFn: ({ slug, form }: { slug: string; form: FormState }) => {
      const { slug: _slug, ...body } = form
      return apiFetch(`/v1/skills/${slug}`, {
        method: "PUT",
        body: JSON.stringify({ ...body, category: body.category || null }),
      })
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["skills"] })
      qc.invalidateQueries({ queryKey: ["skill-detail"] })
      setEditSlug(null)
      setFormError(null)
    },
    onError: (err) => setFormError(err instanceof Error ? err.message : String(err)),
  })

  const deleteMutation = useMutation({
    mutationFn: (slug: string) => apiFetch(`/v1/skills/${slug}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["skills"] })
      setDeleteTarget(null)
    },
  })

  const toggleMutation = useMutation({
    mutationFn: ({ slug, enable }: { slug: string; enable: boolean }) =>
      apiFetch(`/v1/skills/${slug}/${enable ? "enable" : "disable"}`, { method: "POST" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["skills"] })
      qc.invalidateQueries({ queryKey: ["skills-search"] })
    },
  })

  // Trending-skill discovery: agent-skill repos found on GitHub, pending review.
  const [reviewOpen, setReviewOpen] = useState(false)
  const { data: candData } = useQuery({
    queryKey: ["skill-candidates"],
    queryFn: () => apiFetch<{ candidates: SkillCandidate[] }>("/v1/skills/discovery/candidates?status=pending"),
  })
  const candidates = candData?.candidates ?? []
  const discover = useMutation({
    mutationFn: () => apiFetch<{ added: number; scanned: number; pending: number }>("/v1/skills/discovery/run", { method: "POST" }),
    onSuccess: (r) => { qc.invalidateQueries({ queryKey: ["skill-candidates"] }); if (r.pending > 0) setReviewOpen(true) },
  })
  const approveCand = useMutation({
    mutationFn: ({ id, override }: { id: string; override?: boolean }) =>
      apiFetch(`/v1/skills/discovery/candidates/${id}/approve`, { method: "POST", body: JSON.stringify({ override: !!override }) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["skill-candidates"] }); qc.invalidateQueries({ queryKey: ["skills"] }) },
    // A 422 means the security scan blocked it; the scan verdict was stored,
    // so refetch to render the findings and the explicit override button.
    onError: () => qc.invalidateQueries({ queryKey: ["skill-candidates"] }),
  })
  const scanCand = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/skills/discovery/candidates/${id}/scan`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["skill-candidates"] }),
  })
  const rejectCand = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/skills/discovery/candidates/${id}/reject`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["skill-candidates"] }),
  })

  useEffect(() => {
    if (createOpen || editSlug !== null) return
    setFormError(null)
  }, [createOpen, editSlug])

  const rawSkills = debouncedSearch ? (searchResults?.results ?? []) : (allSkills?.skills ?? [])
  // Active view shows live skills; Archived view shows only archived ones.
  const skills = rawSkills
    .filter((s) => (showDisabled ? s.enabled === false : s.enabled !== false))
    .filter((s) => categoryFilter === "all" || (s.category ?? "") === categoryFilter)
  const skillCategories = Array.from(new Set(rawSkills.map((s) => s.category).filter((c): c is string => !!c))).sort()
  const tools = toolsData?.tools ?? []

  const openYamlViewer = async (slug: string) => {
    const detail = await apiFetch<SkillDetail>(`/v1/skills/${slug}`)
    setViewerSkill(detail)
  }

  return (
    <div className="max-w-5xl space-y-4">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-2xl font-bold text-white">Skills</h1>
        <div className="flex items-center gap-2">
          <button
            onClick={() => { setImportError(null); setImportOpen((o) => !o) }}
            className="flex items-center gap-1 px-3 py-1.5 rounded border border-sc-border text-sc-text text-sm hover:bg-sc-hover"
          >
            <LinkIcon size={14} /> From link
          </button>
          <button
            onClick={() => {
              setFormError(null)
              setCreateOpen(true)
            }}
            className="flex items-center gap-1 px-3 py-1.5 rounded bg-sc-accent text-white text-sm hover:bg-sc-accent-hover"
          >
            <Plus size={14} /> New Skill
          </button>
        </div>
      </div>

      {/* Trending-skill discovery: find the month's top agent skills on GitHub */}
      <div className="flex items-center gap-2 rounded-lg border border-sc-border bg-sc-surface px-3 py-2">
        <Sparkles size={15} className="text-amber-400 shrink-0" />
        <span className="text-sm text-sc-text">
          {candidates.length > 0 ? (
            <><span className="font-medium text-amber-300">{candidates.length}</span> trending skill{candidates.length === 1 ? "" : "s"} to review</>
          ) : (
            "Discover the month's top agent skills on GitHub"
          )}
        </span>
        {candidates.length > 0 && (
          <button onClick={() => setReviewOpen((v) => !v)} className="text-xs px-2 py-1 rounded border border-sc-border text-sc-muted hover:text-white hover:bg-sc-hover">
            {reviewOpen ? "Hide" : "Review"}
          </button>
        )}
        <button onClick={() => discover.mutate()} disabled={discover.isPending}
          className="ml-auto flex items-center gap-1 text-xs px-2.5 py-1 rounded-md bg-sc-accent text-white hover:opacity-90 disabled:opacity-60">
          {discover.isPending ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
          {discover.isPending ? "Scanning GitHub…" : "Discover trending"}
        </button>
      </div>
      {discover.isError && <p className="text-xs text-sc-error px-1">{(discover.error as Error).message}</p>}

      {reviewOpen && candidates.length > 0 && (
        <div className="rounded-lg border border-amber-500/25 bg-amber-500/[0.04] p-3 space-y-2">
          {candidates.map((c) => (
            <div key={c.id} className={`rounded-md border bg-sc-bg p-2.5 ${c.scan_risk === "dangerous" ? "border-red-500/40" : "border-sc-border"}`}>
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <a href={c.source_url} target="_blank" rel="noreferrer" className="text-sm font-medium text-white hover:underline truncate">{c.name}</a>
                    <span className="flex items-center gap-0.5 text-[11px] text-amber-300 shrink-0"><Star size={11} fill="currentColor" /> {c.stars.toLocaleString()}</span>
                    {c.scan_risk === "safe" && <span className="flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"><ShieldCheck size={10} /> Scan: safe</span>}
                    {c.scan_risk === "caution" && <span className="flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30"><ShieldAlert size={10} /> Scan: caution</span>}
                    {c.scan_risk === "dangerous" && <span className="flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full bg-red-500/15 text-red-300 border border-red-500/30"><ShieldAlert size={10} /> Scan: dangerous</span>}
                  </div>
                  {c.description && <p className="text-xs text-sc-muted line-clamp-2 mt-0.5">{c.description}</p>}
                  <span className="text-[10px] text-sc-dim font-mono truncate block mt-0.5">{c.source_url.replace("https://github.com/", "")}</span>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button onClick={() => scanCand.mutate(c.id)} disabled={scanCand.isPending}
                    title={c.scanned_at ? "Re-run the security scan" : "Security-scan this skill's content before installing"}
                    className="flex items-center gap-1 text-xs px-2 py-1 rounded border border-sc-border text-sc-muted hover:text-white hover:bg-sc-hover disabled:opacity-50">
                    {scanCand.isPending && scanCand.variables === c.id ? <Loader2 size={12} className="animate-spin" /> : <Shield size={12} />} Scan
                  </button>
                  {c.scan_risk === "dangerous" ? (
                    <button onClick={() => approveCand.mutate({ id: c.id, override: true })} disabled={approveCand.isPending}
                      title="The scan blocked this skill. Installing anyway is at your own risk."
                      className="flex items-center gap-1 text-xs px-2 py-1 rounded bg-red-500/15 text-red-300 hover:bg-red-500/25 disabled:opacity-50"><AlertTriangle size={12} /> Install anyway</button>
                  ) : (
                    <button onClick={() => approveCand.mutate({ id: c.id })} disabled={approveCand.isPending} title="Approve - add to skills (scanned on install)"
                      className="flex items-center gap-1 text-xs px-2 py-1 rounded bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"><Check size={12} /> Add</button>
                  )}
                  <button onClick={() => rejectCand.mutate(c.id)} disabled={rejectCand.isPending} title="Deny"
                    className="p-1 rounded text-sc-muted hover:text-red-300 hover:bg-sc-hover"><X size={13} /></button>
                </div>
              </div>
              {(c.scan_findings ?? []).length > 0 && (
                <ul className="mt-2 pt-2 border-t border-sc-border/60 space-y-1">
                  {c.scan_findings.slice(0, 5).map((f, i) => (
                    <li key={i} className="text-[11px] text-sc-muted flex items-start gap-1.5">
                      <ShieldAlert size={11} className={`shrink-0 mt-0.5 ${f.issue.startsWith("[danger]") ? "text-red-400" : "text-amber-400"}`} />
                      <span className="min-w-0">{f.issue.replace(/^\[danger\] /, "")}{f.excerpt ? <span className="text-sc-dim font-mono"> - "{f.excerpt}"</span> : null}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}

      {importOpen && (
        <div className="rounded-lg border border-sc-border bg-sc-bg-raised p-3">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <LinkIcon size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-sc-dim pointer-events-none" />
              <input
                autoFocus
                value={importUrl}
                onChange={(e) => setImportUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && importUrl.trim() && !importMut.isPending) importMut.mutate(importUrl.trim()) }}
                placeholder="Paste a link to a skill (SKILL.md, .yaml, or raw markdown)…"
                className="w-full pl-9 pr-3 py-2 rounded-lg bg-sc-surface border border-sc-border text-white text-sm focus:outline-none focus:ring-1 focus:ring-sc-accent-hover"
              />
            </div>
            <button
              onClick={() => importMut.mutate(importUrl.trim())}
              disabled={!importUrl.trim() || importMut.isPending}
              className="px-3 py-2 rounded-lg bg-sc-accent text-white text-sm font-medium hover:bg-sc-accent-hover disabled:opacity-40"
            >
              {importMut.isPending ? "Importing…" : "Import"}
            </button>
          </div>
          {importError && <p className="text-xs text-red-400 mt-2">{importError}</p>}
          <p className="text-[11px] text-sc-dim mt-2">Fetches the file and creates a skill from its name, description, and body. e.g. a raw GitHub SKILL.md URL.</p>
        </div>
      )}

      <div className="flex items-center gap-3">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-sc-dim" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search skills..."
            className="w-full pl-9 pr-3 py-2 rounded-lg bg-sc-surface border border-sc-border text-white text-sm focus:outline-none focus:ring-1 focus:ring-sc-accent-hover"
          />
        </div>
        <div className="flex rounded-lg border border-sc-border overflow-hidden text-xs shrink-0">
          {([["active", "Active"], ["archived", "Archived"]] as const).map(([v, label]) => {
            const on = (showDisabled ? "archived" : "active") === v
            return (
              <button
                key={v}
                onClick={() => setShowDisabled(v === "archived")}
                className={`px-3 py-2 transition-colors ${on ? "bg-sc-accent text-white" : "text-sc-muted hover:bg-sc-hover"}`}
              >
                {v === "archived" ? <span className="inline-flex items-center gap-1"><Archive size={12} /> {label}</span> : label}
              </button>
            )
          })}
        </div>
      </div>

      {skillCategories.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <button onClick={() => setCategoryFilter("all")} className={`px-2.5 py-1 rounded-full text-xs ${categoryFilter === "all" ? "bg-sc-accent text-white" : "bg-sc-surface border border-sc-border text-sc-muted hover:text-sc-text"}`}>All</button>
          {skillCategories.map((c) => (
            <button key={c} onClick={() => setCategoryFilter(c)} className={`px-2.5 py-1 rounded-full text-xs capitalize ${categoryFilter === c ? "bg-sc-accent text-white" : "bg-sc-surface border border-sc-border text-sc-muted hover:text-sc-text"}`}>{c}</button>
          ))}
        </div>
      )}

      <LoadingOrEmpty isLoading={skillsLoading && !debouncedSearch} isEmpty={skills.length === 0} emptyMessage={showDisabled ? "Nothing archived yet. Archive a skill to tuck it away here." : "No skills found."}>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {skills.map((s) => {
          const isEnabled = s.enabled !== false
          return (
            <div
              key={s.slug}
              className={`p-4 rounded-lg border border-sc-border bg-sc-surface relative ${isEnabled ? "" : "opacity-60"}`}
            >
              {!isEnabled && (
                <span className="absolute top-2 right-2 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-sc-border-strong text-sc-text-secondary text-[10px]">
                  <Archive size={9} /> Archived
                </span>
              )}
              <div className="flex items-start justify-between mb-2">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-base font-semibold text-white truncate">{s.name}</span>
                    {s.category && (
                      <span className="px-1.5 py-0.5 rounded bg-sc-accent/20 text-sc-accent text-[10px] shrink-0">
                        {s.category}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-sc-dim font-mono mb-1">{s.slug}</div>
                  <p className="text-sm text-sc-muted line-clamp-2">{s.description}</p>
                  {s.required_tools.length > 0 && (
                    <div className="flex gap-1 flex-wrap mt-2">
                      {s.required_tools.map((t) => (
                        <span key={t} className="px-1.5 py-0.5 rounded bg-sc-elevated text-sc-dim text-[10px]">
                          {t}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="flex flex-col gap-1 ml-2">
                  <button
                    onClick={() => {
                      setFormError(null)
                      setEditSlug(s.slug)
                    }}
                    title="Edit"
                    className="text-sc-dim hover:text-sc-text-bright p-1"
                  >
                    <Pencil size={14} />
                  </button>
                  <button
                    onClick={() => openYamlViewer(s.slug)}
                    aria-label="View YAML" title="View YAML"
                    className="text-sc-dim hover:text-sc-text-bright p-1"
                  >
                    <FileText size={14} />
                  </button>
                  {isEnabled ? (
                    <button
                      onClick={() => toggleMutation.mutate({ slug: s.slug, enable: false })}
                      aria-label="Archive skill" title="Archive - hide from the active list, kept safe in Archived"
                      disabled={toggleMutation.isPending}
                      className="text-sc-dim hover:text-amber-400 p-1 disabled:opacity-50"
                    >
                      <Archive size={14} />
                    </button>
                  ) : (
                    <>
                      <button
                        onClick={() => toggleMutation.mutate({ slug: s.slug, enable: true })}
                        aria-label="Restore skill" title="Restore to active"
                        disabled={toggleMutation.isPending}
                        className="text-sc-dim hover:text-green-400 p-1 disabled:opacity-50"
                      >
                        <ArchiveRestore size={14} />
                      </button>
                      <button
                        onClick={() => setDeleteTarget(s)}
                        aria-label="Delete permanently" title="Delete permanently"
                        className="text-sc-dim hover:text-red-400 p-1"
                      >
                        <Trash2 size={14} />
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          )
        })}
      </div>
      </LoadingOrEmpty>

      {createOpen && (
        <SkillForm
          mode="create"
          initial={{}}
          tools={tools}
          onCancel={() => setCreateOpen(false)}
          onSubmit={(form) => createMutation.mutate(form)}
          submitting={createMutation.isPending}
          error={formError}
        />
      )}

      {editSlug && editingDetail && (
        <SkillForm
          mode="edit"
          initial={{
            name: editingDetail.name,
            slug: editingDetail.slug,
            description: editingDetail.description,
            category: editingDetail.category ?? "",
            model_tier: (editingDetail.model_tier ?? "any") as "any" | "fast" | "balanced" | "frontier",
            required_tools: editingDetail.required_tools,
            instructions: editingDetail.instructions,
            examples: editingDetail.examples ?? [],
            enabled: editingDetail.enabled ?? true,
          }}
          tools={tools}
          onCancel={() => setEditSlug(null)}
          onSubmit={(form) => updateMutation.mutate({ slug: editingDetail.slug, form })}
          submitting={updateMutation.isPending}
          error={formError}
        />
      )}

      {viewerSkill && <YamlViewer skill={viewerSkill} onClose={() => setViewerSkill(null)} />}

      {deleteTarget && (
        <ConfirmDelete
          name={deleteTarget.name}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => deleteMutation.mutate(deleteTarget.slug)}
          pending={deleteMutation.isPending}
        />
      )}
    </div>
  )
}
