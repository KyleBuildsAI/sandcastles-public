/**
 * CredentialPicker - dropdown over connected integrations.
 *
 * Used by node fields with type='credential'. Filters by the field's
 * credentialKind (e.g. 'gmail' for an Email send node) so the user
 * only sees credentials that can satisfy the field.
 *
 * The integrations API stores OAuth tokens server-side; we never
 * see the secret value here. The picked entry's slug + provider go
 * onto the node's data.{key} field; the executor resolves the actual
 * token at run time.
 */
import { useQuery } from "@tanstack/react-query"
import { Loader2, Lock } from "../../components/lucide"
import { apiFetch } from "../../lib/api"

interface IntegrationRow {
  id: string
  provider: string
  status: string
  account?: string | null
}

export function CredentialPicker({ value, onChange, kind, required }: {
  value: string
  onChange: (v: string) => void
  /** "any" shows everything; otherwise filter by provider prefix. */
  kind: "gmail" | "calendar" | "drive" | "telegram" | "discord" | "any"
  required?: boolean
}) {
  const { data, isLoading } = useQuery({
    queryKey: ["wf-integrations"],
    queryFn: () => apiFetch<{ integrations: IntegrationRow[] } | IntegrationRow[]>("/v1/integrations"),
  })
  const list = Array.isArray(data) ? data : data?.integrations ?? []
  const filtered = kind === "any"
    ? list
    : list.filter((i) => i.provider.toLowerCase().startsWith(kind))

  if (isLoading) return <span className="text-[10px] text-sc-dim inline-flex items-center gap-1"><Loader2 size={10} className="animate-spin" /> loading credentials…</span>

  if (filtered.length === 0) {
    return (
      <div className="text-[10px] text-amber-300 px-2 py-1.5 rounded border border-amber-500/40 bg-amber-950/30">
        No {kind === "any" ? "" : kind + " "}credential connected. Visit /integrations to add one.
      </div>
    )
  }
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={`w-full bg-sc-elevated border ${required && !value ? "border-red-500/60" : "border-sc-border-strong"} rounded px-2 py-1.5 text-xs text-sc-text-bright`}
    >
      <option value="">- select credential{required ? "" : " (optional)"} -</option>
      {filtered.map((i) => (
        <option key={i.id} value={i.id}>
          {i.provider}{i.account ? ` · ${i.account}` : ""} {i.status === "connected" ? "" : `(${i.status})`}
        </option>
      ))}
    </select>
  )
}

export function CredentialIndicator() {
  return <Lock size={9} className="text-sc-dim inline-block" />
}
