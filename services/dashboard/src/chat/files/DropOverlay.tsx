/**
 * DropOverlay - full-area dashed-border target shown over the chat
 * pane while the user is dragging files. The wrapper component owns
 * the dragenter/dragover/drop event listeners; this just renders the
 * visual.
 */
import { Upload } from "../../components/lucide"

export function DropOverlay({ visible }: { visible: boolean }) {
  if (!visible) return null
  return (
    <div
      aria-hidden
      className="absolute inset-0 z-40 pointer-events-none flex items-center justify-center"
    >
      <div className="absolute inset-2 rounded-2xl border-2 border-dashed border-sc-accent bg-sc-accent/10" />
      <div className="relative flex flex-col items-center gap-2 px-6 py-4 rounded-xl bg-sc-bg/90 border border-sc-accent shadow-2xl">
        <Upload size={28} className="text-sc-accent" />
        <div className="text-sm font-medium text-sc-text">Drop files to add them to this chat</div>
        <div className="text-[11px] text-sc-dim">Up to 10 files · 25 MB each · PDF, DOCX, CSV, XLSX, images, code</div>
      </div>
    </div>
  )
}
