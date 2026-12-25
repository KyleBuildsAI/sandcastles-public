import { Loader2, Check, AlertTriangle, Cloud } from "../../components/lucide"
import type { SaveStatus } from "./useArtifactAutosave"

/** Tiny pill that shows the autosave state next to the artifact title. */
export function SaveBadge({ status, lastSavedAt, errorMsg }: {
  status: SaveStatus
  lastSavedAt: Date | null
  errorMsg: string | null
}) {
  let icon, label, cls
  switch (status) {
    case "saving": icon = <Loader2 size={11} className="animate-spin" />; label = "Saving…"; cls = "text-sc-muted"; break
    case "saved":  icon = <Check size={11} />; label = lastSavedAt ? `Saved ${lastSavedAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Saved"; cls = "text-emerald-400"; break
    case "dirty":  icon = <Cloud size={11} />; label = "Unsaved changes"; cls = "text-amber-400"; break
    case "error":  icon = <AlertTriangle size={11} />; label = `Save failed: ${errorMsg ?? "unknown"}`; cls = "text-red-400"; break
    default:       icon = null; label = "Idle"; cls = "text-sc-dim"
  }
  return (
    <span className={`inline-flex items-center gap-1 text-[10px] ${cls}`} title={errorMsg ?? undefined}>
      {icon} <span className="truncate max-w-[14rem]">{label}</span>
    </span>
  )
}
