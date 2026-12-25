import { useState, useEffect, useMemo } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { Star, Pencil, Trash2, Plus, X, Search, Puzzle, Sparkles, Loader2, Trash, Archive, ArchiveRestore } from "../components/lucide"

interface AssistantListItem {
  id: string
  name: string
  slug: string
  description: string
  model: string
  is_default: boolean
  favorite: boolean
  enabled: boolean
  routing_tier: string
  avatar_url?: string | null
}

interface AssistantDetail extends AssistantListItem {
  system_prompt: string
  temperature: number | string
  max_tokens: number
  avatar_url?: string | null
  avatar_prompt?: string | null
}

interface ModelEntry {
  name: string
  tier: string
}

interface McpServer {
  id: string
  name: string
  description: string
  category: string
  enabled: boolean
}

interface FormState {
  name: string
  slug: string
  description: string
  system_prompt: string
  model: string
  temperature: number
  max_tokens: number
  routing_tier: "fast" | "balanced" | "frontier"
  is_default: boolean
}

const emptyForm: FormState = {
  name: "",
  slug: "",
  description: "",
  system_prompt: "",
  model: "claude-sonnet",
  temperature: 0.7,
  max_tokens: 8192,
  routing_tier: "balanced",
  is_default: false,
}

const tierColor: Record<string, string> = {
  fast: "bg-green-500/10 text-green-400",
  balanced: "bg-sc-accent/10 text-sc-accent",
  frontier: "bg-purple-500/10 text-purple-400",
}

function McpPicker({ assistantSlug }: { assistantSlug: string | null }) {
  const qc = useQueryClient()
  const [search, setSearch] = useState("")

  const { data: allMcps } = useQuery({
    queryKey: ["mcp-all"],
    queryFn: () => apiFetch<{ servers: McpServer[] }>("/v1/mcp"),
  })

  const { data: assignedData } = useQuery({
    queryKey: ["assistant-mcps", assistantSlug],
    queryFn: () => apiFetch<{ mcps: McpServer[] }>(`/v1/assistants/${assistantSlug}/mcps`),
    enabled: !!assistantSlug,
  })

  const assigned = useMemo(() => new Set((assignedData?.mcps ?? []).map((m) => m.id)), [assignedData])
  const servers = allMcps?.servers ?? []

  const filtered = useMemo(() => {
    if (!search.trim()) return servers
    const q = search.toLowerCase()
    return servers.filter((s) => s.name.toLowerCase().includes(q) || s.category.toLowerCase().includes(q))
  }, [servers, search])

  const saveMutation = useMutation({
    mutationFn: (ids: string[]) =>
      apiFetch(`/v1/assistants/${assistantSlug}/mcps`, { method: "PUT", body: JSON.stringify({ mcp_ids: ids }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["assistant-mcps", assistantSlug] }),
  })

  const toggle = (id: string) => {
    const next = new Set(assigned)
    if (next.has(id)) next.delete(id); else next.add(id)
    saveMutation.mutate([...next])
  }

  if (!assistantSlug) return null

  return (
    <div>
      <label className="text-xs text-sc-dim flex items-center gap-1 mb-1"><Puzzle size={12} /> MCP Servers ({assigned.size} assigned)</label>
      <div className="relative mb-2">
        <Search size={14} className="absolute left-2.5 top-2.5 text-sc-dim" />
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search MCPs..."
          className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 pl-8 text-sm text-sc-text-bright"
        />
      </div>
      <div className="max-h-48 overflow-y-auto border border-sc-border-strong rounded bg-sc-bg">
        {filtered.map((s) => (
          <button
            key={s.id}
            onClick={() => toggle(s.id)}
            className={`w-full text-left px-3 py-1.5 flex items-center justify-between text-sm hover:bg-sc-elevated transition-colors ${assigned.has(s.id) ? "bg-sc-elevated/50" : ""}`}
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${assigned.has(s.id) ? "bg-green-400" : "bg-sc-meta"}`} />
              <span className="text-sc-text-bright truncate">{s.name}</span>
              <span className="text-[10px] text-sc-dim">{s.category}</span>
            </div>
            {assigned.has(s.id) && <X size={12} className="text-sc-dim shrink-0" />}
          </button>
        ))}
        {filtered.length === 0 && <div className="px-3 py-2 text-xs text-sc-dim">No MCPs found</div>}
      </div>
    </div>
  )
}

interface AvatarModelInfo { id: string; name: string; description: string; category: "ai" | "deterministic"; promptAware: boolean; speed: string; requiresKey?: string }

function AvatarPicker({ assistantSlug, assistantName, currentUrl, currentPrompt }: { assistantSlug: string; assistantName: string; currentUrl: string | null | undefined; currentPrompt: string | null | undefined }) {
  const qc = useQueryClient()
  const [prompt, setPrompt] = useState(currentPrompt ?? "")
  const [showPromptInput, setShowPromptInput] = useState(false)
  const [selectedModel, setSelectedModel] = useState<string>("fast")

  useEffect(() => {
    setPrompt(currentPrompt ?? "")
  }, [currentPrompt])

  const { data: modelData } = useQuery({
    queryKey: ["avatar-models"],
    queryFn: () => apiFetch<{ models: AvatarModelInfo[]; available: { openai: boolean; google: boolean } }>("/v1/avatar/models"),
  })

  const generate = useMutation({
    mutationFn: (customPrompt?: string) => apiFetch<{ avatar_url: string; provider: string }>(
      `/v1/assistants/${assistantSlug}/avatar/generate`,
      { method: "POST", body: JSON.stringify({ prompt: customPrompt ?? undefined, model: selectedModel }) }
    ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["assistants"] })
      qc.invalidateQueries({ queryKey: ["assistant-detail"] })
    },
  })

  const clear = useMutation({
    mutationFn: () => apiFetch(`/v1/assistants/${assistantSlug}/avatar`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["assistants"] })
      qc.invalidateQueries({ queryKey: ["assistant-detail"] })
    },
  })

  return (
    <div>
      <label className="text-xs text-sc-dim flex items-center gap-1 mb-2"><Sparkles size={12} /> Avatar</label>
      <div className="flex items-center gap-3">
        {currentUrl ? (
          <img src={currentUrl} alt={assistantName} className="w-16 h-16 rounded-full object-cover border border-sc-border-strong shrink-0" />
        ) : (
          <div className="w-16 h-16 rounded-full bg-gradient-to-br from-sc-accent to-purple-600 flex items-center justify-center text-white font-bold text-xl shrink-0 border border-sc-border-strong">
            {assistantName.charAt(0).toUpperCase()}
          </div>
        )}
        <div className="flex flex-col gap-1.5 flex-1">
          <button
            type="button"
            onClick={() => showPromptInput ? generate.mutate(prompt || undefined) : generate.mutate(undefined)}
            disabled={generate.isPending}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-gradient-to-r from-yellow-600 to-orange-600 text-white hover:brightness-110 disabled:opacity-50 w-fit"
          >
            {generate.isPending ? <><Loader2 size={12} className="animate-spin" /> Generating...</> : <><Sparkles size={12} /> {currentUrl ? "Regenerate" : "Generate Avatar"}</>}
          </button>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setShowPromptInput(!showPromptInput)} className="text-[10px] text-sc-dim hover:text-sc-text-secondary">
              {showPromptInput ? "Hide prompt" : "Custom prompt"}
            </button>
            {currentUrl && (
              <button type="button" onClick={() => clear.mutate()} disabled={clear.isPending} className="text-[10px] text-sc-dim hover:text-red-400 flex items-center gap-1">
                <Trash size={10} /> Remove
              </button>
            )}
          </div>
        </div>
      </div>
      {showPromptInput && (
        <div className="mt-2 space-y-2">
          <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={2}
            placeholder="e.g. A wise owl wearing glasses, purple background"
            className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-xs text-sc-text-bright" />
          <div>
            <label className="text-[10px] text-sc-dim block mb-1">Image Model</label>
            <select value={selectedModel} onChange={(e) => setSelectedModel(e.target.value)}
              className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-xs text-sc-text-bright">
              {(modelData?.models ?? []).map((m) => {
                const disabled = (m.requiresKey === "openai" && !modelData?.available.openai) || (m.requiresKey === "google" && !modelData?.available.google)
                return (
                  <option key={m.id} value={m.id} disabled={disabled}>
                    {m.name} {m.promptAware ? "" : "(not prompt-aware)"} {disabled ? "- no API key" : ""}
                  </option>
                )
              })}
            </select>
            {modelData && (
              <p className="text-[10px] text-sc-meta mt-1">
                {modelData.models.find((m) => m.id === selectedModel)?.description}
              </p>
            )}
          </div>
        </div>
      )}
      {generate.isError && (
        <div className="mt-2 p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-300 leading-relaxed">
          {generate.error instanceof Error ? generate.error.message : "Failed to generate"}
        </div>
      )}
    </div>
  )
}

function AssistantForm({
  mode,
  initial,
  models,
  onCancel,
  onSubmit,
  submitting,
  error,
  avatarUrl,
  avatarPrompt,
}: {
  mode: "create" | "edit"
  initial: Partial<FormState>
  models: ModelEntry[]
  onCancel: () => void
  onSubmit: (form: FormState) => void
  submitting: boolean
  error: string | null
  avatarUrl?: string | null
  avatarPrompt?: string | null
}) {
  const [form, setForm] = useState<FormState>({ ...emptyForm, ...initial })
  const update = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }))

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4 overflow-y-auto" onClick={onCancel}>
      <div
        className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-3xl w-full max-h-[90vh] overflow-y-auto p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-bold text-white">{mode === "create" ? "Create Assistant" : `Edit ${form.name}`}</h2>
          <button onClick={onCancel} className="text-sc-dim hover:text-white">
            <X size={18} />
          </button>
        </div>

        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-sc-dim block mb-1">Name</label>
              <input
                value={form.name}
                onChange={(e) => update("name", e.target.value)}
                placeholder="Strategist"
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
              />
            </div>
            <div>
              <label className="text-xs text-sc-dim block mb-1">Slug {mode === "edit" && <span className="text-sc-meta">(cannot be changed)</span>}</label>
              <input
                value={form.slug}
                onChange={(e) => update("slug", e.target.value)}
                placeholder="strategist"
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
              placeholder="One-line description of what this assistant does"
              className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
            />
          </div>

          <div>
            <label className="text-xs text-sc-dim block mb-1">System Prompt ({form.system_prompt.length} chars)</label>
            <textarea
              value={form.system_prompt}
              onChange={(e) => update("system_prompt", e.target.value)}
              rows={10}
              placeholder="You are a..."
              className="w-full bg-sc-bg border border-sc-border-strong rounded px-3 py-2 text-xs text-sc-text-bright font-mono"
            />
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div>
              <label className="text-xs text-sc-dim block mb-1">Model</label>
              <select
                value={form.model}
                onChange={(e) => update("model", e.target.value)}
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
              >
                {models.map((m) => (
                  <option key={m.name} value={m.name}>
                    {m.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-xs text-sc-dim block mb-1">Temperature</label>
              <input
                type="number"
                value={form.temperature}
                onChange={(e) => { const v = parseFloat(e.target.value); update("temperature", Number.isFinite(v) ? v : 0) }}
                min={0}
                max={2}
                step={0.1}
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
              />
            </div>
            <div>
              <label className="text-xs text-sc-dim block mb-1">Max Tokens</label>
              <input
                type="number"
                value={form.max_tokens}
                onChange={(e) => { const v = parseInt(e.target.value, 10); update("max_tokens", Number.isFinite(v) ? v : 100) }}
                min={100}
                max={200000}
                step={100}
                className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright"
              />
            </div>
          </div>

          <div>
            <label className="text-xs text-sc-dim block mb-1">Routing Tier</label>
            <div className="flex gap-3">
              {(["fast", "balanced", "frontier"] as const).map((t) => (
                <label key={t} className="flex items-center gap-2 text-sm text-sc-text-secondary">
                  <input
                    type="radio"
                    name="routing_tier"
                    value={t}
                    checked={form.routing_tier === t}
                    onChange={() => update("routing_tier", t)}
                  />
                  {t}
                </label>
              ))}
            </div>
          </div>

          {mode === "edit" && <AvatarPicker assistantSlug={form.slug} assistantName={form.name} currentUrl={avatarUrl} currentPrompt={avatarPrompt} />}

          {mode === "edit" && <McpPicker assistantSlug={form.slug} />}

          {mode === "edit" && (
            <label className="flex items-center gap-2 text-sm text-sc-text-secondary">
              <input
                type="checkbox"
                checked={form.is_default}
                onChange={(e) => update("is_default", e.target.checked)}
              />
              Set as default assistant
            </label>
          )}

          {error && (
            <div className="p-2 rounded bg-red-500/10 border border-red-500/30 text-xs text-red-400">{error}</div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button onClick={onCancel} className="px-4 py-2 rounded text-sm text-sc-muted hover:text-white">
              Cancel
            </button>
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
    </div>
  )
}

function ConfirmDialog({
  title, message, confirmLabel, confirmColor = "bg-red-600 hover:bg-red-500", pending, onCancel, onConfirm,
}: {
  title: string; message: string; confirmLabel: string; confirmColor?: string
  pending: boolean; onCancel: () => void; onConfirm: () => void
}) {
  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onCancel}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-md w-full p-6" onClick={(e) => e.stopPropagation()}>
        <h2 className="text-lg font-bold text-white mb-2">{title}</h2>
        <p className="text-sm text-sc-muted mb-4">{message}</p>
        <div className="flex justify-end gap-2">
          <button onClick={onCancel} className="px-4 py-2 rounded text-sm text-sc-muted hover:text-white">Cancel</button>
          <button onClick={onConfirm} disabled={pending} className={`px-4 py-2 rounded text-sm text-white disabled:opacity-50 ${confirmColor}`}>
            {pending ? "Working…" : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

export default function Assistants() {
  const qc = useQueryClient()
  const [showDisabled, setShowDisabled] = useState(false)
  const [editId, setEditId] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<AssistantListItem | null>(null)
  const [hardDeleteTarget, setHardDeleteTarget] = useState<AssistantListItem | null>(null)
  const [formError, setFormError] = useState<string | null>(null)

  const { data, isLoading } = useQuery({
    queryKey: ["assistants", showDisabled],
    queryFn: () =>
      apiFetch<{ assistants: AssistantListItem[] }>(
        showDisabled ? "/v1/assistants?include_disabled=true" : "/v1/assistants"
      ),
  })

  const { data: editingDetail } = useQuery({
    queryKey: ["assistant-detail", editId],
    queryFn: () => apiFetch<AssistantDetail>(`/v1/assistants/${editId}`),
    enabled: !!editId,
  })

  const { data: modelsData } = useQuery({
    queryKey: ["models"],
    queryFn: () => apiFetch<{ models: ModelEntry[] }>("/v1/models"),
  })

  const createMutation = useMutation({
    mutationFn: (form: FormState) =>
      apiFetch("/v1/assistants", { method: "POST", body: JSON.stringify(form) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["assistants"] })
      setCreateOpen(false)
      setFormError(null)
    },
    onError: (err) => setFormError(err instanceof Error ? err.message : String(err)),
  })

  const updateMutation = useMutation({
    mutationFn: ({ slug, form }: { slug: string; form: FormState }) => {
      // Strip slug field from update body
      const { slug: _slug, ...body } = form
      return apiFetch(`/v1/assistants/${slug}`, { method: "PUT", body: JSON.stringify(body) })
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["assistants"] })
      qc.invalidateQueries({ queryKey: ["assistant-detail"] })
      setEditId(null)
      setFormError(null)
    },
    onError: (err) => setFormError(err instanceof Error ? err.message : String(err)),
  })

  const deleteMutation = useMutation({
    mutationFn: (slug: string) => apiFetch(`/v1/assistants/${slug}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["assistants"] })
      setDeleteTarget(null)
    },
  })

  const enableMutation = useMutation({
    mutationFn: (slug: string) => apiFetch(`/v1/assistants/${slug}/enable`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["assistants"] }),
  })

  const favoriteMutation = useMutation({
    mutationFn: (slug: string) => apiFetch(`/v1/assistants/${slug}/favorite`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["assistants"] }),
  })

  // Permanent removal (distinct from Archive). ?hard=true deletes the row.
  const hardDeleteMutation = useMutation({
    mutationFn: (slug: string) => apiFetch(`/v1/assistants/${slug}?hard=true`, { method: "DELETE" }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["assistants"] }); setHardDeleteTarget(null) },
  })

  useEffect(() => {
    if (createOpen || editId === null) return
    setFormError(null)
  }, [createOpen, editId])

  const assistants = data?.assistants ?? []
  const models = modelsData?.models ?? []

  if (isLoading) return <p className="text-sc-dim">Loading...</p>

  return (
    <div className="max-w-5xl space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-white">Assistants</h1>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-sc-muted">
            <input
              type="checkbox"
              checked={showDisabled}
              onChange={(e) => setShowDisabled(e.target.checked)}
            />
            Show archived
          </label>
          <button
            onClick={() => {
              setFormError(null)
              setCreateOpen(true)
            }}
            className="flex items-center gap-1 px-3 py-1.5 rounded bg-sc-accent text-white text-sm hover:bg-sc-accent-hover"
          >
            <Plus size={14} /> New Assistant
          </button>
        </div>
      </div>

      <div className="grid md:grid-cols-2 gap-4">
        {assistants.map((a) => (
          <div
            key={a.id}
            className={`p-4 rounded-lg border bg-sc-surface ${a.enabled ? "border-sc-border" : "border-sc-border opacity-50"}`}
          >
            <div className="flex items-start justify-between mb-2">
              <div className="flex items-start gap-3 flex-1 min-w-0">
                {a.avatar_url ? (
                  <img src={a.avatar_url} alt={a.name} className="w-12 h-12 rounded-full object-cover border border-sc-border-strong shrink-0" />
                ) : (
                  <div className="w-12 h-12 rounded-full bg-gradient-to-br from-sc-accent to-purple-600 flex items-center justify-center text-white font-bold text-lg shrink-0 border border-sc-border-strong">
                    {a.name.charAt(0).toUpperCase()}
                  </div>
                )}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-lg font-semibold text-white truncate">{a.name}</span>
                    {a.favorite && <Star size={14} className="text-yellow-400 fill-yellow-400 shrink-0" />}
                    {a.is_default && <span className="text-[10px] px-1.5 py-0.5 rounded shrink-0 bg-sc-accent/15 text-sc-accent border border-sc-accent/30">Default</span>}
                    <span className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${tierColor[a.routing_tier] ?? "bg-sc-border-strong text-sc-text-secondary"}`}>
                      {a.routing_tier}
                    </span>
                  </div>
                  <div className="text-xs text-sc-dim font-mono mb-1">
                    {a.slug} &middot; {a.model}
                  </div>
                  <p className="text-sm text-sc-muted line-clamp-2">{a.description}</p>
                </div>
              </div>
              <div className="flex flex-col gap-1 ml-2">
                <button
                  onClick={() => favoriteMutation.mutate(a.slug)}
                  title={a.favorite ? "Unfavorite" : "Favorite (pins to top)"}
                  className={`p-1 ${a.favorite ? "text-yellow-400" : "text-sc-dim hover:text-yellow-400"}`}
                >
                  <Star size={14} className={a.favorite ? "fill-yellow-400" : ""} />
                </button>
                <button
                  onClick={() => { setFormError(null); setEditId(a.slug) }}
                  title="Edit"
                  className="text-sc-dim hover:text-sc-text-bright p-1"
                >
                  <Pencil size={14} />
                </button>
                {a.enabled ? (
                  <button
                    onClick={() => setDeleteTarget(a)}
                    disabled={a.is_default}
                    title={a.is_default ? "Can't archive the default" : "Archive"}
                    className="text-sc-dim hover:text-amber-400 disabled:opacity-30 disabled:hover:text-sc-dim p-1"
                  >
                    <Archive size={14} />
                  </button>
                ) : (
                  <button
                    onClick={() => enableMutation.mutate(a.slug)}
                    aria-label="Restore" title="Restore"
                    className="text-sc-dim hover:text-green-400 p-1"
                  >
                    <ArchiveRestore size={14} />
                  </button>
                )}
                <button
                  onClick={() => setHardDeleteTarget(a)}
                  disabled={a.is_default}
                  title={a.is_default ? "Can't delete the default" : "Delete permanently"}
                  className="text-sc-dim hover:text-red-400 disabled:opacity-30 disabled:hover:text-sc-dim p-1"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>

      {createOpen && (
        <AssistantForm
          mode="create"
          initial={{}}
          models={models}
          onCancel={() => setCreateOpen(false)}
          onSubmit={(form) => createMutation.mutate(form)}
          submitting={createMutation.isPending}
          error={formError}
        />
      )}

      {editId && editingDetail && (
        <AssistantForm
          mode="edit"
          initial={{
            name: editingDetail.name,
            slug: editingDetail.slug,
            description: editingDetail.description,
            system_prompt: editingDetail.system_prompt,
            model: editingDetail.model,
            temperature: Number(editingDetail.temperature),
            max_tokens: editingDetail.max_tokens,
            routing_tier: editingDetail.routing_tier as "fast" | "balanced" | "frontier",
            is_default: editingDetail.is_default,
          }}
          models={models}
          avatarUrl={editingDetail.avatar_url}
          avatarPrompt={editingDetail.avatar_prompt}
          onCancel={() => setEditId(null)}
          onSubmit={(form) => updateMutation.mutate({ slug: editingDetail.slug, form })}
          submitting={updateMutation.isPending}
          error={formError}
        />
      )}

      {deleteTarget && (
        <ConfirmDialog
          title={`Archive '${deleteTarget.name}'?`}
          message="Archived assistants are hidden from lists and can't be selected for new chats. You can restore them anytime (turn on 'Show archived'). Existing chats are unchanged."
          confirmLabel="Archive"
          confirmColor="bg-amber-600 hover:bg-amber-500"
          pending={deleteMutation.isPending}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => deleteMutation.mutate(deleteTarget.slug)}
        />
      )}

      {hardDeleteTarget && (
        <ConfirmDialog
          title={`Delete '${hardDeleteTarget.name}'?`}
          message="This permanently removes the assistant and its MCP assignments. This can't be undone. (To just hide it, use Archive instead.)"
          confirmLabel="Delete forever"
          pending={hardDeleteMutation.isPending}
          onCancel={() => setHardDeleteTarget(null)}
          onConfirm={() => hardDeleteMutation.mutate(hardDeleteTarget.slug)}
        />
      )}
    </div>
  )
}
