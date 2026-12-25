import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import ModelBadges, { useModelBadges } from "./ModelBadges"

/**
 * Shared model picker for the widget surfaces. Phase 2a uses it for the
 * authoring model on the synthesize form; Phase 2b reuses it for the runtime
 * model (manifest.behavior.model) on the edit form. Presentational: value in,
 * onChange out, so each call site owns its own state.
 *
 * Options are every ENABLED model from GET /v1/models. The first option is the
 * "Auto" sentinel (value "" -> onChange(null)) meaning "no override; use the
 * frontier-tier default routing". Models whose last health check returned
 * "failed" are rendered but disabled, matching the codebase's unhealthy
 * convention (lib/model-selection.ts: only the explicit "failed" bucket is
 * unhealthy; untested/null and "working" stay selectable). This is deliberately
 * not the chat picker: no favorites filter, no auto sentinel beyond the first
 * option. The option value is the model `name`, which is exactly what
 * chatCompletion's model-override arg expects.
 */
interface WidgetModelOption {
  name: string
  tier: string
  provider: string
  enabled: boolean
  health_status: string | null
}

export default function WidgetModelPicker({
  value,
  onChange,
  id,
  className,
  disabled,
}: {
  value: string | null
  onChange: (m: string | null) => void
  id?: string
  className?: string
  disabled?: boolean
}) {
  const { data } = useQuery({
    queryKey: ["models-widgets"],
    queryFn: () => apiFetch<{ models: WidgetModelOption[] }>("/v1/models"),
  })
  const { badgesFor } = useModelBadges()
  // Builder surfaces want CODE quality: recommended coding models float to
  // the top of the list (same badge engine as chat + Models page).
  const models = (data?.models ?? [])
    .filter((m) => m.enabled !== false)
    .sort((a, b) => {
      const ac = badgesFor(a.name).some((x) => x.id === "coder") ? 0 : 1
      const bc = badgesFor(b.name).some((x) => x.id === "coder") ? 0 : 1
      return ac - bc
    })
  const selectedBadges = value ? badgesFor(value) : []
  return (
    <span className="inline-flex flex-col gap-1 min-w-0 align-middle">
      <select
        id={id}
        value={value ?? ""}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value === "" ? null : e.target.value)}
        className={className ?? "max-w-full min-w-0 bg-sc-elevated border border-sc-border text-sc-text rounded px-2 py-1.5 text-sm focus:outline-none"}
      >
        <option value="">Auto (frontier default)</option>
        {models.map((m) => (
          <option key={m.name} value={m.name} disabled={m.health_status === "failed"}>
            {m.name} ({m.tier}/{m.provider}){badgesFor(m.name).some((x) => x.id === "coder") ? " · coder" : ""}
          </option>
        ))}
      </select>
      {selectedBadges.length > 0 && <ModelBadges model={value} max={4} />}
    </span>
  )
}
