/**
 * Central icon layer - IBM Carbon (@carbon/icons-react).
 *
 * The app imports SEMANTIC icons from here (AgentIcon, WorkflowIcon,
 * RuntimeIcon, TerminalIcon, ...) rather than importing a vendor icon set in
 * every file, so swapping or retuning the icon set is a one-file change.
 *
 * Carbon notes vs the old Lucide icons:
 *  - Carbon icons are FILLED and default to `fill="currentColor"`, so they
 *    inherit text color from `text-*` utilities exactly like the old stroke
 *    icons did - pass `className` for color, `size` for dimensions.
 *  - Carbon's design grid is 16/20/24/32; prefer `size={20}` for nav.
 *  - Accessibility: pass `aria-label` for a meaningful icon (Carbon sets
 *    role="img"); omit it for decorative icons (add `aria-hidden` at the call
 *    site if it sits next to a text label).
 *
 * This file is the migration seam: as pages move off `lucide-react`, point
 * them here. Chosen for a system / agent-runtime aesthetic over generic SaaS.
 */
import type { ComponentType } from "react"
import {
  Home, Chat, Catalog, VolumeUp, Terminal, Code, Forum, Globe,
  Task, Column, Folder, Calendar, Flow, Loop, Application, Apps, Draw, Layers, Template, Portfolio, FolderMoveTo,
  Group, Bot, Network_3, Rocket, Book, Tools, MachineLearning, Microscope, Cognitive,
  MachineLearningModel, Api, Plug, ConnectionSignal, DirectionFork,
  Money, Wallet, Activity, Security, Notification, SettingsAdjust, Growth, Favorite,
  Assembly, Idea, Chemistry, Notebook, Settings, Renew, WarningAlt,
  SidePanelClose, SidePanelOpen, Menu, Close, ChevronDown, ChevronRight,
} from "@carbon/icons-react"

/** Minimal prop surface every icon supports (a subset of Carbon's props). */
export type IconProps = {
  size?: number | string
  className?: string
  "aria-label"?: string
  "aria-hidden"?: boolean | "true" | "false"
}
export type IconType = ComponentType<IconProps>

// ── Navigation / domain (system + agent-runtime oriented) ───────────────────
export const HomeIcon = Home as IconType
export const GettingStartedIcon = Idea as IconType
export const DeepResearchIcon = Microscope as IconType
export const DeepThoughtIcon = Cognitive as IconType
export const EvolutionIcon = Growth as IconType
export const CodeIcon = Code as IconType
export const HeartbeatIcon = Favorite as IconType
export const ChannelsIcon = Forum as IconType
export const BrowserIcon = Globe as IconType
export const ChatIcon = Chat as IconType
export const LibraryIcon = Catalog as IconType
export const VoiceIcon = VolumeUp as IconType
export const TerminalIcon = Terminal as IconType
export const RuntimeIcon = Terminal as IconType

export const TasksIcon = Task as IconType
export const KanbanIcon = Column as IconType
export const ProjectsIcon = Folder as IconType
export const SchedulesIcon = Calendar as IconType
export const WorkflowIcon = Flow as IconType
export const LoopsIcon = Loop as IconType
export const CuratorIcon = FolderMoveTo as IconType
export const DocsIcon = Notebook as IconType
export const WidgetsIcon = Application as IconType
export const AppsIcon = Apps as IconType
export const DrawIcon = Draw as IconType
export const CanvasIcon = Layers as IconType
export const DesignIcon = Template as IconType
export const HeadhunterIcon = Portfolio as IconType

export const AssistantsIcon = Group as IconType
export const AgentIcon = Bot as IconType
export const MultiAgentIcon = Network_3 as IconType
export const SandIcon = Rocket as IconType
export const SkillsIcon = Book as IconType
export const ToolsIcon = Tools as IconType
export const MemoryIcon = MachineLearning as IconType

export const ModelIcon = MachineLearningModel as IconType
export const ModelApiIcon = Api as IconType
export const McpIcon = Plug as IconType
export const IntegrationsIcon = ConnectionSignal as IconType
export const RoutingIcon = DirectionFork as IconType

export const CostIcon = Money as IconType
export const WalletIcon = Wallet as IconType
export const ObservabilityIcon = Activity as IconType
export const SecurityIcon = Security as IconType
// Meta-harness = the self-improving loop; Renew's circular arrows read as
// continuous self-improvement (distinct from Trust's Security shield).
export const MetaHarnessIcon = Renew as IconType
export const AlertsIcon = Notification as IconType
export const DeadLetterIcon = WarningAlt as IconType
export const TuneIcon = SettingsAdjust as IconType

export const AiIcon = Assembly as IconType
export const AutoSkillIcon = Idea as IconType
export const ExperimentIcon = Chemistry as IconType
export const SettingsIcon = Settings as IconType

// ── Chrome / controls ───────────────────────────────────────────────────────
export const CollapseIcon = SidePanelClose as IconType
export const ExpandIcon = SidePanelOpen as IconType
export const MenuIcon = Menu as IconType
export const CloseIcon = Close as IconType
export const NotificationIcon = Notification as IconType
export const ChevronDownIcon = ChevronDown as IconType
export const ChevronRightIcon = ChevronRight as IconType
