/**
 * Carbon-backed drop-in for the lucide-react names the app used, generated
 * during the migration off lucide. Every export renders an IBM Carbon icon
 * (fill=currentColor), so text color / animate-spin / size classes on the call
 * sites keep working unchanged. New code should prefer the SEMANTIC names in
 * ./icons; these name-compatible aliases exist to retire lucide in one pass.
 */
import type { ComponentType, SVGProps } from "react"
import {
  Stethoscope as _Stethoscope,
  Activity as _Activity,
  Add as _Add,
  Api as _Api,
  Application as _Application,
  Apps as _Apps,
  Archive as _Archive,
  ArrowDown as _ArrowDown,
  ArrowLeft as _ArrowLeft,
  ArrowRight as _ArrowRight,
  ArrowUp as _ArrowUp,
  Attachment as _Attachment,
  BareMetalServer as _BareMetalServer,
  Book as _Book,
  Bookmark as _Bookmark,
  Bot as _Bot,
  Box as _Box,
  Branch as _Branch,
  Calendar as _Calendar,
  Catalog as _Catalog,
  Categories as _Categories,
  ChartBar as _ChartBar,
  ChartLineData as _ChartLineData,
  Chat as _Chat,
  ChatLaunch as _ChatLaunch,
  Checkmark as _Checkmark,
  CheckmarkFilled as _CheckmarkFilled,
  CheckmarkOutline as _CheckmarkOutline,
  Chemistry as _Chemistry,
  ChevronDown as _ChevronDown,
  ChevronLeft as _ChevronLeft,
  ChevronRight as _ChevronRight,
  ChevronUp as _ChevronUp,
  Chip as _Chip,
  CircleDash as _CircleDash,
  Close as _Close,
  Cloud as _Cloud,
  Code as _Code,
  ColorPalette as _ColorPalette,
  Compass as _Compass,
  Copy as _Copy,
  DataBase as _DataBase,
  Debug as _Debug,
  DirectionFork as _DirectionFork,
  Document as _Document,
  DocumentAudio as _DocumentAudio,
  DocumentBlank as _DocumentBlank,
  DocumentExport as _DocumentExport,
  DocumentImport as _DocumentImport,
  DocumentSketch as _DocumentSketch,
  DocumentTasks as _DocumentTasks,
  DocumentUnknown as _DocumentUnknown,
  DocumentVideo as _DocumentVideo,
  Download as _Download,
  Draggable as _Draggable,
  Draw as _Draw,
  Edit as _Edit,
  Education as _Education,
  Email as _Email,
  Error as _Error,
  ErrorFilled as _ErrorFilled,
  FaceSatisfied as _FaceSatisfied,
  Favorite as _Favorite,
  Filter as _Filter,
  Fire as _Fire,
  Flag as _Flag,
  Flash as _Flash,
  Flow as _Flow,
  Folder as _Folder,
  FolderAdd as _FolderAdd,
  FolderDetails as _FolderDetails,
  FolderOff as _FolderOff,
  FolderOpen as _FolderOpen,
  Function as _Function,
  GameConsole as _GameConsole,
  Globe as _Globe,
  Group as _Group,
  Growth as _Growth,
  Help as _Help,
  Home as _Home,
  Idea as _Idea,
  Image as _Image,
  ImageReference as _ImageReference,
  Information as _Information,
  Json as _Json,
  Keyboard as _Keyboard,
  Language as _Language,
  Launch as _Launch,
  Layers as _Layers,
  Link as _Link,
  List as _List,
  ListChecked as _ListChecked,
  ListDropdown as _ListDropdown,
  ListNumbered as _ListNumbered,
  Location as _Location,
  Locked as _Locked,
  Logout as _Logout,
  MachineLearning as _MachineLearning,
  MagicWand as _MagicWand,
  MagicWandFilled as _MagicWandFilled,
  MailAll as _MailAll,
  Maximize as _Maximize,
  Medication as _Medication,
  Menu as _Menu,
  Meter as _Meter,
  Microphone as _Microphone,
  MicrophoneOff as _MicrophoneOff,
  Minimize as _Minimize,
  Misuse as _Misuse,
  Mobile as _Mobile,
  Money as _Money,
  Moon as _Moon,
  Music as _Music,
  Network_3 as _Network_3,
  Notebook as _Notebook,
  Notification as _Notification,
  OverflowMenuVertical as _OverflowMenuVertical,
  Password as _Password,
  Pause as _Pause,
  PauseFilled as _PauseFilled,
  Pen as _Pen,
  Plane as _Plane,
  Play as _Play,
  Plug as _Plug,
  Portfolio as _Portfolio,
  Power as _Power,
  PresentationFile as _PresentationFile,
  PullRequest as _PullRequest,
  Purchase as _Purchase,
  Radar as _Radar,
  Rain as _Rain,
  RainDrop as _RainDrop,
  Redo as _Redo,
  Renew as _Renew,
  Repeat as _Repeat,
  Reset as _Reset,
  Restaurant as _Restaurant,
  Return as _Return,
  Rocket as _Rocket,
  Rss as _Rss,
  Save as _Save,
  Scales as _Scales,
  Screen as _Screen,
  Script as _Script,
  Search as _Search,
  Security as _Security,
  Send as _Send,
  Settings as _Settings,
  SettingsAdjust as _SettingsAdjust,
  SidePanelClose as _SidePanelClose,
  SidePanelOpen as _SidePanelOpen,
  Split as _Split,
  Star as _Star,
  StarFilled as _StarFilled,
  StopFilledAlt as _StopFilledAlt,
  SubtractAlt as _SubtractAlt,
  Sun as _Sun,
  Sunrise as _Sunrise,
  Table as _Table,
  TaskView as _TaskView,
  Template as _Template,
  Terminal as _Terminal,
  TextBold as _TextBold,
  TextFont as _TextFont,
  TextItalic as _TextItalic,
  TextMining as _TextMining,
  TextScale as _TextScale,
  TextUnderline as _TextUnderline,
  ThumbsDown as _ThumbsDown,
  ThumbsUp as _ThumbsUp,
  Time as _Time,
  Tools as _Tools,
  TrashCan as _TrashCan,
  TreeView as _TreeView,
  Trophy as _Trophy,
  Undo as _Undo,
  Upload as _Upload,
  User as _User,
  UserAvatar as _UserAvatar,
  Video as _Video,
  View as _View,
  ViewOff as _ViewOff,
  VolumeMute as _VolumeMute,
  VolumeUp as _VolumeUp,
  Wallet as _Wallet,
  Warning as _Warning,
  WarningAlt as _WarningAlt,
  WifiOff as _WifiOff,
  Windy as _Windy,
} from "@carbon/icons-react"

export type IconProps = SVGProps<SVGSVGElement> & {
  size?: number | string
}
type I = ComponentType<IconProps>
export type LucideIcon = I
export type LucideProps = IconProps

export const Activity = _Activity as I
export const AlertCircle = _Warning as I
export const AlertOctagon = _Misuse as I
export const AlertTriangle = _WarningAlt as I
export const AppWindow = _Application as I
export const Archive = _Archive as I
export const ArchiveRestore = _DocumentImport as I
export const ArrowDown = _ArrowDown as I
export const ArrowLeft = _ArrowLeft as I
export const ArrowLeftCircle = _ArrowLeft as I
export const ArrowRight = _ArrowRight as I
export const ArrowRightCircle = _ArrowRight as I
export const ArrowUp = _ArrowUp as I
export const BadgeCheck = _CheckmarkFilled as I
export const Ban = _Error as I
export const BarChart3 = _ChartBar as I
export const Bell = _Notification as I
export const Blocks = _Application as I
export const Bold = _TextBold as I
export const BookMarked = _Bookmark as I
export const BookOpen = _Book as I
export const Bot = _Bot as I
export const Boxes = _Box as I
export const Brain = _MachineLearning as I
export const Briefcase = _Portfolio as I
export const Bug = _Debug as I
export const Cake = _Restaurant as I
export const Calendar = _Calendar as I
export const CalendarCheck = _Calendar as I
export const CalendarClock = _Time as I
export const CalendarDays = _Calendar as I
export const Check = _Checkmark as I
export const CheckCircle = _CheckmarkOutline as I
export const CheckCircle2 = _CheckmarkFilled as I
export const ChevronDown = _ChevronDown as I
export const ChevronLeft = _ChevronLeft as I
export const ChevronRight = _ChevronRight as I
export const ChevronUp = _ChevronUp as I
export const Circle = _CircleDash as I
export const CircleSlash = _Error as I
export const ClipboardList = _ListChecked as I
export const Clock = _Time as I
export const Cloud = _Cloud as I
export const CloudRain = _Rain as I
export const Code = _Code as I
export const Code2 = _Code as I
export const Cog = _Settings as I
export const Coins = _Money as I
export const Command = _Terminal as I
export const Compass = _Compass as I
export const Component = _Application as I
export const Copy = _Copy as I
export const CornerDownLeft = _Return as I
export const Cpu = _Chip as I
export const CreditCard = _Purchase as I
export const Database = _DataBase as I
export const Diamond = _Categories as I
export const DollarSign = _Money as I
export const Download = _Download as I
export const Droplet = _RainDrop as I
export const ExternalLink = _Launch as I
export const Eye = _View as I
export const EyeOff = _ViewOff as I
export const Feather = _Pen as I
export const File = _Document as I
export const FileArchive = _Archive as I
export const FileAudio = _DocumentAudio as I
export const FileCode = _DocumentBlank as I
export const FileCode2 = _DocumentBlank as I
export const FileDown = _DocumentExport as I
export const FileEdit = _Edit as I
export const FileImage = _DocumentSketch as I
export const FileJson = _Json as I
export const FileSpreadsheet = _DocumentTasks as I
export const FileText = _Document as I
export const FileVideo = _DocumentVideo as I
export const FileWarning = _DocumentUnknown as I
export const Film = _Video as I
export const Filter = _Filter as I
export const Flag = _Flag as I
export const Flame = _Fire as I
export const FlaskConical = _Chemistry as I
export const Folder = _Folder as I
export const FolderClosed = _Folder as I
export const FolderDown = _FolderDetails as I
export const FolderMinus = _FolderOff as I
export const FolderOpen = _FolderOpen as I
export const FolderPlus = _FolderAdd as I
export const FolderTree = _TreeView as I
export const FunctionSquare = _Function as I
export const Gamepad2 = _GameConsole as I
export const Gauge = _Meter as I
export const GitBranch = _Branch as I
export const GitPullRequest = _PullRequest as I
export const Globe = _Globe as I
export const GraduationCap = _Education as I
export const GripVertical = _Draggable as I
export const HandCoins = _Money as I
export const HardDrive = _DataBase as I
export const Heading1 = _TextScale as I
export const Heading2 = _TextScale as I
export const Heading3 = _TextScale as I
export const HeartHandshake = _Favorite as I
export const HeartPulse = _Favorite as I
export const Stethoscope = _Stethoscope as I
export const HelpCircle = _Help as I
export const History = _Time as I
export const Home = _Home as I
export const Hourglass = _Time as I
export const Image = _Image as I
export const ImagePlus = _ImageReference as I
export const Inbox = _MailAll as I
export const Info = _Information as I
export const Italic = _TextItalic as I
export const KeyRound = _Password as I
export const Keyboard = _Keyboard as I
export const Languages = _Language as I
export const Laugh = _FaceSatisfied as I
export const Layers = _Layers as I
export const LayoutGrid = _Apps as I
export const LayoutTemplate = _Template as I
export const Library = _Catalog as I
export const Lightbulb = _Idea as I
export const Link = _Link as I
export const List = _List as I
export const ListChecks = _ListChecked as I
export const ListOrdered = _ListNumbered as I
export const ListPlus = _ListDropdown as I
export const ListTodo = _TaskView as I
export const Loader2 = _Renew as I
export const Lock = _Locked as I
export const LogOut = _Logout as I
export const Mail = _Email as I
export const MapPin = _Location as I
export const Maximize2 = _Maximize as I
export const MemoryStick = _Chip as I
export const Menu = _Menu as I
export const MessageCircleQuestion = _Help as I
export const MessageSquare = _Chat as I
export const MessageSquarePlus = _ChatLaunch as I
export const MessagesSquare = _Chat as I
export const Mic = _Microphone as I
export const MicOff = _MicrophoneOff as I
export const Minimize2 = _Minimize as I
export const MinusCircle = _SubtractAlt as I
export const Monitor = _Screen as I
export const Moon = _Moon as I
export const MoreVertical = _OverflowMenuVertical as I
export const Music = _Music as I
export const Network = _Network_3 as I
export const NotebookPen = _Notebook as I
export const Palette = _ColorPalette as I
export const PanelLeftClose = _SidePanelClose as I
export const PanelLeftOpen = _SidePanelOpen as I
export const Paperclip = _Attachment as I
export const Pause = _Pause as I
export const PauseCircle = _PauseFilled as I
export const PenLine = _Edit as I
export const Pencil = _Edit as I
export const PencilRuler = _Draw as I
export const Pill = _Medication as I
export const Plane = _Plane as I
export const Play = _Play as I
export const Plug = _Plug as I
export const Plus = _Add as I
export const Power = _Power as I
export const Presentation = _PresentationFile as I
export const Puzzle = _Application as I
export const Radar = _Radar as I
export const Redo = _Redo as I
export const Redo2 = _Redo as I
export const RefreshCcw = _Renew as I
export const RefreshCw = _Renew as I
export const Repeat = _Repeat as I
export const Rocket = _Rocket as I
export const RotateCcw = _Reset as I
export const RotateCw = _Renew as I
export const Route = _DirectionFork as I
export const Rss = _Rss as I
export const Save = _Save as I
export const Scale = _Scales as I
export const Scan = _Radar as I
export const ScanText = _TextMining as I
export const ScrollText = _Script as I
export const Search = _Search as I
export const Send = _Send as I
export const Server = _BareMetalServer as I
export const ServerCrash = _BareMetalServer as I
export const Settings = _Settings as I
export const Settings2 = _SettingsAdjust as I
export const Shapes = _Categories as I
export const Shield = _Security as I
export const ShieldAlert = _Security as I
export const ShieldCheck = _Security as I
export const SlidersHorizontal = _SettingsAdjust as I
export const Smartphone = _Mobile as I
export const Sparkles = _MagicWand as I
export const SplitSquareHorizontal = _Split as I
export const Square = _StopFilledAlt as I
// lucide's <Star fill="none" /> vs <Star fill="currentColor" /> idiom:
// lucide draws one stroked glyph whose interior the `fill` prop paints,
// but Carbon glyphs are single fill-based paths - passing fill="none"
// rendered nothing at all (the "missing favorite star" bug). Map the
// idiom onto Carbon's outline/filled pair instead: a real fill value
// picks the filled glyph, absent or "none" picks the outline.
export const Star: I = ({ fill, ...props }: IconProps) => {
  const Glyph = (fill && fill !== "none" ? _StarFilled : _Star) as I
  return <Glyph {...props} />
}
export const Sun = _Sun as I
export const Sunrise = _Sunrise as I
export const Table2 = _Table as I
export const Target = _Portfolio as I
export const Terminal = _Terminal as I
export const TerminalSquare = _Terminal as I
export const TestTube = _Chemistry as I
export const ThumbsDown = _ThumbsDown as I
export const ThumbsUp = _ThumbsUp as I
export const Trash = _TrashCan as I
export const Trash2 = _TrashCan as I
export const TrendingDown = _ChartLineData as I
export const TrendingUp = _Growth as I
export const Trophy = _Trophy as I
export const Type = _TextFont as I
export const Underline = _TextUnderline as I
export const Undo = _Undo as I
export const Undo2 = _Undo as I
export const Upload = _Upload as I
export const User = _User as I
export const UserCircle = _UserAvatar as I
export const Users = _Group as I
export const Video = _Video as I
export const Volume2 = _VolumeUp as I
export const VolumeOff = _VolumeMute as I
export const Wallet = _Wallet as I
export const Wand2 = _MagicWandFilled as I
export const Webhook = _Api as I
export const WifiOff = _WifiOff as I
export const Wind = _Windy as I
export const Workflow = _Flow as I
export const Wrench = _Tools as I
export const X = _Close as I
export const XCircle = _ErrorFilled as I
export const Zap = _Flash as I
