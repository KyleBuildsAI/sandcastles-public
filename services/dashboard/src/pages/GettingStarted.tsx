import { useState, useEffect } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { Sparkles, Save, Check, Loader2 } from "../components/lucide"

interface CoreItem { key: string; value: string; category: string }
interface Field { key: string; label: string; hint: string; category: string; multiline: boolean }

// Each field is written as one core-memory entry. Core memory is rendered into
// every system prompt (see api lib/memory/core-memory renderCoreMemoryBlock),
// so these answers reach the assistant on every turn AND show on the Memory page.
const FIELDS: Field[] = [
  { key: "preferred_name", label: "What should I call you?", hint: "The name I'll use in every conversation.", category: "identity", multiline: false },
  { key: "role", label: "What do you do?", hint: "Your role or focus, so I can pitch answers at the right level.", category: "identity", multiline: false },
  { key: "about_me", label: "Tell me a bit about yourself", hint: "Background, expertise, interests, anything that helps me help you.", category: "identity", multiline: true },
  { key: "communication_style", label: "How do you like me to communicate?", hint: "Tone, length, and any hard rules I should always follow.", category: "preference", multiline: true },
  { key: "current_focus", label: "What are you working on right now?", hint: "Optional. Current projects or goals I should keep in mind.", category: "context", multiline: true },
]

const STYLE_CHIPS = ["Concise and direct", "Detailed and thorough", "Casual tone", "Technical depth", "Show your reasoning", "No fluff"]

/**
 * The "Getting Started" personalization form. Lives as a card on the Memory
 * page (it was a standalone category before). Each field is saved as a core
 * memory entry that reaches the assistant every turn.
 */
export default function GettingStarted() {
  const qc = useQueryClient()
  const [values, setValues] = useState<Record<string, string>>({})
  const [seeded, setSeeded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)

  const { data: coreData } = useQuery({
    queryKey: ["core-memory"],
    queryFn: () => apiFetch<{ items: CoreItem[] }>("/v1/memory/core"),
  })
  const { data: profile } = useQuery({
    queryKey: ["profile"],
    queryFn: () => apiFetch<{ username: string }>("/v1/profile"),
  })

  // Seed the form once from existing core memory (so re-visiting shows saved
  // answers), falling back to the account username for the preferred name.
  useEffect(() => {
    if (seeded || !coreData) return
    const next: Record<string, string> = {}
    for (const f of FIELDS) {
      const existing = coreData.items.find((i) => i.key === f.key)
      next[f.key] = existing?.value ?? ""
    }
    if (!next.preferred_name && profile?.username && profile.username !== "User") next.preferred_name = profile.username
    setValues(next)
    setSeeded(true)
  }, [coreData, profile, seeded])

  const set = (key: string, v: string) => { setValues((p) => ({ ...p, [key]: v })); setSavedAt(null) }

  const appendChip = (chip: string) => {
    const cur = values.communication_style ?? ""
    if (cur.toLowerCase().includes(chip.toLowerCase())) return
    set("communication_style", cur.trim() ? `${cur.trim().replace(/\.?\s*$/, "")}. ${chip}.` : `${chip}.`)
  }

  const save = async () => {
    setSaving(true); setError(null)
    const failures: string[] = []
    for (const f of FIELDS) {
      const value = (values[f.key] ?? "").trim()
      if (!value) continue
      try {
        const res = await apiFetch<{ success?: boolean }>("/v1/memory/core", {
          method: "POST",
          body: JSON.stringify({ key: f.key, value, category: f.category }),
        })
        if (res && res.success === false) failures.push(f.label)
      } catch (e) {
        failures.push(`${f.label} (${e instanceof Error ? e.message : "failed"})`)
      }
    }
    qc.invalidateQueries({ queryKey: ["core-memory"] })
    setSaving(false)
    if (failures.length) setError(`Couldn't save: ${failures.join("; ")}`)
    else setSavedAt(Date.now())
  }

  const anyValue = FIELDS.some((f) => (values[f.key] ?? "").trim().length > 0)

  return (
    <div className="p-5 rounded-xl border border-sc-border bg-sc-surface">
      <div className="mb-4">
        <h2 className="text-base font-semibold text-white flex items-center gap-2"><Sparkles size={17} className="text-sc-accent" /> Getting started</h2>
        <p className="text-sm text-sc-muted mt-1 leading-relaxed">
          Tell the assistant about you and how you like to work. This is saved to memory and used in every
          conversation, so it can call you the right name and help the way you prefer.
        </p>
      </div>

      <div className="space-y-4">
        {FIELDS.map((f) => (
          <div key={f.key}>
            <label className="text-sm font-medium text-white block mb-1">{f.label}</label>
            <p className="text-xs text-sc-dim mb-2">{f.hint}</p>
            {f.multiline ? (
              <textarea
                value={values[f.key] ?? ""}
                onChange={(e) => set(f.key, e.target.value)}
                rows={3}
                className="w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-sm text-sc-text-bright focus:outline-none focus:ring-1 focus:ring-sc-accent"
              />
            ) : (
              <input
                value={values[f.key] ?? ""}
                onChange={(e) => set(f.key, e.target.value)}
                maxLength={200}
                className="w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-sm text-sc-text-bright focus:outline-none focus:ring-1 focus:ring-sc-accent"
              />
            )}
            {f.key === "communication_style" && (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {STYLE_CHIPS.map((c) => (
                  <button key={c} type="button" onClick={() => appendChip(c)}
                    className="text-xs px-2.5 py-1 rounded-full border border-sc-border text-sc-muted hover:text-white hover:border-sc-accent/60 hover:bg-sc-accent/10 transition-colors">
                    + {c}
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      {error && <div className="mt-4 p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-300">{error}</div>}

      <div className="flex items-center gap-3 mt-5">
        <button onClick={save} disabled={saving || !anyValue}
          className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">
          {saving ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />}
          {saving ? "Saving to memory…" : "Save to memory"}
        </button>
        {savedAt && (
          <span className="flex items-center gap-1.5 text-sm text-emerald-400"><Check size={15} /> Saved. I'll remember this.</span>
        )}
      </div>
    </div>
  )
}
