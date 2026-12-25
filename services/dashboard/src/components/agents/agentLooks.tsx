/**
 * Agent "looks" - the icon + color a user picks for an agent they create.
 * Stored in the agent's config JSONB ({ icon, color }); rendered here so the
 * creator, the cards, and the run dialogs all agree. Keys stay stable even if
 * we swap the underlying lucide glyph.
 */
import type { IconProps } from "../lucide"
import {
  Bot, Brain, Rocket, Sparkles, Code, BookOpen, Database, Bug, Briefcase,
  GraduationCap, Plane, FlaskConical, Radar, Compass, Feather, Palette,
  Shield, Target, Trophy, Lightbulb, Flame, Globe, Mail, Music,
} from "../lucide"

export const AGENT_ICONS: Record<string, React.ComponentType<IconProps>> = {
  bot: Bot, brain: Brain, rocket: Rocket, sparkles: Sparkles, code: Code,
  book: BookOpen, database: Database, bug: Bug, briefcase: Briefcase,
  graduation: GraduationCap, plane: Plane, flask: FlaskConical, radar: Radar,
  compass: Compass, feather: Feather, palette: Palette, shield: Shield,
  target: Target, trophy: Trophy, lightbulb: Lightbulb, flame: Flame,
  globe: Globe, mail: Mail, music: Music,
}
export const AGENT_ICON_KEYS = Object.keys(AGENT_ICONS)

// Each color = a text class (the glyph) plus a soft tile background/border.
export const AGENT_COLORS: Record<string, { text: string; tile: string }> = {
  accent: { text: "text-sc-accent", tile: "bg-sc-accent/15 border-sc-accent/30" },
  green: { text: "text-green-400", tile: "bg-green-500/15 border-green-500/30" },
  purple: { text: "text-purple-400", tile: "bg-purple-500/15 border-purple-500/30" },
  yellow: { text: "text-yellow-400", tile: "bg-yellow-500/15 border-yellow-500/30" },
  cyan: { text: "text-cyan-400", tile: "bg-cyan-500/15 border-cyan-500/30" },
  pink: { text: "text-pink-400", tile: "bg-pink-500/15 border-pink-500/30" },
  orange: { text: "text-orange-400", tile: "bg-orange-500/15 border-orange-500/30" },
  red: { text: "text-red-400", tile: "bg-red-500/15 border-red-500/30" },
  emerald: { text: "text-emerald-400", tile: "bg-emerald-500/15 border-emerald-500/30" },
  sky: { text: "text-sky-400", tile: "bg-sky-500/15 border-sky-500/30" },
  fuchsia: { text: "text-fuchsia-400", tile: "bg-fuchsia-500/15 border-fuchsia-500/30" },
  amber: { text: "text-amber-400", tile: "bg-amber-500/15 border-amber-500/30" },
  lime: { text: "text-lime-400", tile: "bg-lime-500/15 border-lime-500/30" },
  rose: { text: "text-rose-400", tile: "bg-rose-500/15 border-rose-500/30" },
  teal: { text: "text-teal-400", tile: "bg-teal-500/15 border-teal-500/30" },
  indigo: { text: "text-indigo-400", tile: "bg-indigo-500/15 border-indigo-500/30" },
}
export const AGENT_COLOR_KEYS = Object.keys(AGENT_COLORS)

export interface AgentLook { icon?: string; color?: string }

/** The icon tile shown on an agent card, in its chosen color. */
export function AgentAvatar({ look, size = 20, tile = true }: { look: AgentLook | undefined; size?: number; tile?: boolean }) {
  const Icon = AGENT_ICONS[look?.icon ?? "bot"] ?? Bot
  const color = AGENT_COLORS[look?.color ?? "accent"] ?? AGENT_COLORS.accent
  if (!tile) return <Icon size={size} className={color.text} />
  return (
    <span className={`inline-flex items-center justify-center rounded-lg border ${color.tile}`} style={{ width: size + 14, height: size + 14 }}>
      <Icon size={size} className={color.text} />
    </span>
  )
}
