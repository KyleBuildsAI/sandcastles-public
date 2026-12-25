/**
 * ModelBadges - colorful at-a-glance capability pills for any model name.
 *
 * One shared component so every model surface (chat picker, Models page,
 * widget/app builders, SandBar) says the same thing about the same model.
 * Badge assignments come from /v1/models/badges (data-driven from the
 * registry + leaderboard-calibrated rules) and are cached once per session,
 * so new models get badges everywhere automatically.
 */
import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { Trophy, Code, PenLine, Brain, Zap, DollarSign, Target, Eye, Home } from "./lucide"

export interface BadgeDef { id: string; label: string; color: string; description: string }

/** System icons per badge id - same icon family as the rest of the app. */
const BADGE_ICONS: Record<string, React.ComponentType<{ size?: number | string; className?: string }>> = {
  frontier: Trophy, coder: Code, writer: PenLine, reasoning: Brain,
  fast: Zap, cheap: DollarSign, value: Target, vision: Eye, local: Home,
}
interface BadgesPayload { catalog: BadgeDef[]; badges: Record<string, string[]> }

export function useModelBadges() {
  const { data } = useQuery({
    queryKey: ["model-badges"],
    queryFn: () => apiFetch<BadgesPayload>("/v1/models/badges"),
    staleTime: 5 * 60_000,
  })
  const catalog = new Map((data?.catalog ?? []).map((b) => [b.id, b]))
  const badgesFor = (model: string | null | undefined): BadgeDef[] => {
    if (!model || !data) return []
    const ids = data.badges[model] ?? []
    return ids.map((id) => catalog.get(id)).filter((b): b is BadgeDef => !!b)
  }
  return { badgesFor, catalog: data?.catalog ?? [], loaded: !!data }
}

/** Pill row. `max` caps how many show (rest collapse into "+N"). */
export default function ModelBadges({ model, max = 3, size = "xs" }: {
  model: string | null | undefined
  max?: number
  size?: "xs" | "sm"
}) {
  const { badgesFor } = useModelBadges()
  const badges = badgesFor(model)
  if (badges.length === 0) return null
  const shown = badges.slice(0, max)
  const extra = badges.length - shown.length
  const cls = size === "sm" ? "text-[11px] px-2 py-0.5" : "text-[9px] px-1.5 py-px"
  const iconSize = size === "sm" ? 11 : 9
  return (
    <span className="inline-flex items-center gap-1 flex-wrap align-middle">
      {shown.map((b) => {
        const Icon = BADGE_ICONS[b.id]
        return (
          <span key={b.id} title={b.description}
            className={`${cls} rounded-full border font-medium whitespace-nowrap inline-flex items-center gap-1 ${b.color}`}>
            {Icon && <Icon size={iconSize} className="shrink-0" />} {b.label}
          </span>
        )
      })}
      {extra > 0 && <span className={`${cls} rounded-full border border-sc-border text-sc-dim`}>+{extra}</span>}
    </span>
  )
}
