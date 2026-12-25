// H10: Shared confirmation dialog. Replaces inline ConfirmDelete in
// Assistants, Skills, and Schedules - and stands in for window.confirm() so
// deletes don't show the raw "<ip> says" native prompt. Portaled to <body> so
// a page's glass backdrop-filter can't trap the fixed overlay.
import { createPortal } from "react-dom"

interface Props {
  title: string
  message: string
  onCancel: () => void
  onConfirm: () => void
  pending: boolean
  confirmLabel?: string
  confirmColor?: string
}

export default function ConfirmDialog({
  title, message, onCancel, onConfirm, pending,
  confirmLabel = "Delete", confirmColor = "bg-red-600 hover:bg-red-500",
}: Props) {
  return createPortal(
    <div className="fixed inset-0 bg-black/70 backdrop-blur-sm z-[100] flex items-center justify-center p-4" onClick={onCancel}>
      <div className="bg-sc-bg-raised border border-sc-border-strong rounded-xl max-w-md w-full p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <h2 className="text-lg font-bold text-white mb-2">{title}</h2>
        <p className="text-sm text-sc-muted mb-4">{message}</p>
        <div className="flex justify-end gap-2">
          <button onClick={onCancel} className="px-4 py-2 rounded text-sm text-sc-muted hover:text-white">Cancel</button>
          <button
            onClick={onConfirm}
            disabled={pending}
            className={`px-4 py-2 rounded text-sm text-white disabled:opacity-50 ${confirmColor}`}
          >
            {pending ? "Working..." : confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
