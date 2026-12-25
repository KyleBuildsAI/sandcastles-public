/**
 * FeedbackButton - a top-bar entry point to report a bug or request a feature.
 * Opens a modal where the user picks a type, writes a note, optionally attaches
 * a screenshot (drop / paste / pick), and sends it. Delivery is server-side
 * (email to the maintainer + GitHub issue if configured). A Discord join link
 * is always offered. Designed to be as low-friction as possible.
 */
import { useState, useRef } from "react"
import { createPortal } from "react-dom"
import { MessageSquarePlus, Bug, Sparkles, ImagePlus, X, Loader2, Check, Send } from "../components/lucide"
import { apiFetch } from "../lib/api"

const DISCORD_URL = "https://discord.gg/853bKVv7"

async function fileToDataUri(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(new Error("Could not read image"))
    r.readAsDataURL(file)
  })
}

export default function FeedbackButton() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        onClick={() => setOpen(true)}
        title="Send feedback - report a bug or request a feature"
        aria-label="Send feedback"
        className="p-1.5 rounded-lg text-sc-muted hover:text-sc-text hover:bg-sc-elevated transition-colors"
      >
        <MessageSquarePlus size={18} />
      </button>
      {open && <FeedbackModal onClose={() => setOpen(false)} />}
    </>
  )
}

function FeedbackModal({ onClose }: { onClose: () => void }) {
  const [type, setType] = useState<"bug" | "feature">("bug")
  const [text, setText] = useState("")
  const [image, setImage] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  async function addImage(file: File | undefined | null) {
    if (!file || !file.type.startsWith("image/")) return
    if (file.size > 8 * 1024 * 1024) { setError("Image is too large (max 8 MB)."); return }
    setError(null)
    try { setImage(await fileToDataUri(file)) } catch { setError("Could not read that image.") }
  }

  async function submit() {
    if (!text.trim()) { setError("Please describe the bug or request."); return }
    setBusy(true); setError(null)
    try {
      const r = await apiFetch<{ ok: boolean; channels: string[] }>("/v1/feedback/report", {
        method: "POST",
        body: JSON.stringify({
          type, text: text.trim(), image: image ?? undefined,
          context: { page: window.location.pathname, userAgent: navigator.userAgent },
        }),
      })
      setDone(r.channels ?? [])
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't send. Try our Discord below.")
    } finally {
      setBusy(false)
    }
  }

  // Portal to <body> so the overlay escapes the app shell's stacking context -
  // the page content renders inside <main class="sc-glass-panel"> whose
  // backdrop-filter creates a stacking context that would trap a fixed overlay
  // BELOW the top bar. A high z-index + a stronger, blurred backdrop keep it
  // clearly above all chrome with real contrast against the dark page.
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm" onClick={onClose}>
      <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl border border-sc-border bg-sc-bg-raised shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 px-4 py-3 border-b border-sc-border">
          <MessageSquarePlus size={18} className="text-sc-accent" />
          <h2 className="text-sm font-semibold text-sc-text-bright flex-1">Send feedback</h2>
          <button onClick={onClose} className="text-sc-muted hover:text-sc-text" aria-label="Close"><X size={18} /></button>
        </div>

        {done ? (
          <div className="p-6 text-center space-y-3">
            <div className="w-12 h-12 mx-auto rounded-full bg-emerald-500/15 text-emerald-400 flex items-center justify-center"><Check size={26} /></div>
            <div className="text-sc-text-bright font-medium">Thanks - your feedback is on its way.</div>
            <div className="text-xs text-sc-muted">
              {done.includes("email") && done.includes("github") ? "Sent by email and opened as a GitHub issue."
                : done.includes("github") ? "Opened as a GitHub issue." : "Sent to the SandCastles team."}
            </div>
            <a href={DISCORD_URL} target="_blank" rel="noreferrer" className="inline-flex text-xs text-sc-accent hover:underline">Join the community on Discord</a>
            <div><button onClick={onClose} className="mt-1 px-4 py-2 rounded-lg bg-sc-accent text-white text-sm font-medium">Done</button></div>
          </div>
        ) : (
          <div className="p-4 space-y-3">
            {/* Type */}
            <div className="grid grid-cols-2 gap-2">
              {([["bug", Bug, "Bug"], ["feature", Sparkles, "Feature request"]] as const).map(([id, Icon, label]) => (
                <button key={id} type="button" onClick={() => setType(id)}
                  className={`flex items-center justify-center gap-2 px-3 py-2 rounded-lg border text-sm transition-colors ${type === id ? "border-sc-accent bg-sc-accent/15 text-sc-accent" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}>
                  <Icon size={15} /> {label}
                </button>
              ))}
            </div>

            {/* Text */}
            <textarea
              value={text} onChange={(e) => setText(e.target.value)} rows={5} autoFocus
              onPaste={(e) => { const f = Array.from(e.clipboardData.files).find((x) => x.type.startsWith("image/")); if (f) addImage(f) }}
              placeholder={type === "bug" ? "What happened? What did you expect? Steps to reproduce help a lot." : "What would you like SandCastles to do?"}
              className="w-full bg-sc-bg border border-sc-border rounded-lg px-3 py-2 text-sm text-sc-text placeholder:text-sc-dim resize-y focus:outline-none focus:border-sc-accent/50"
            />

            {/* Image */}
            {image ? (
              <div className="relative rounded-lg border border-sc-border overflow-hidden">
                <img src={image} alt="attachment" className="max-h-48 w-full object-contain bg-sc-bg" />
                <button onClick={() => setImage(null)} className="absolute top-1.5 right-1.5 w-7 h-7 rounded-full bg-black/60 text-white flex items-center justify-center hover:bg-black/80" aria-label="Remove image"><X size={14} /></button>
              </div>
            ) : (
              <label
                onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => { e.preventDefault(); setDragOver(false); addImage(e.dataTransfer.files?.[0]) }}
                className={`flex items-center justify-center gap-2 px-3 py-3 rounded-lg border border-dashed cursor-pointer text-xs transition-colors ${dragOver ? "border-sc-accent bg-sc-accent/10 text-sc-accent" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}
              >
                <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={(e) => addImage(e.target.files?.[0])} />
                <ImagePlus size={15} /> Add a screenshot (optional) - drop, paste, or browse
              </label>
            )}

            {error && <div className="text-xs text-sc-error">{error}</div>}

            <div className="flex items-center gap-2 pt-1">
              <a href={DISCORD_URL} target="_blank" rel="noreferrer" className="text-xs text-sc-muted hover:text-sc-accent flex-1">Prefer chat? Join our Discord →</a>
              <button onClick={submit} disabled={busy || !text.trim()}
                className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-sc-accent text-white text-sm font-medium hover:brightness-110 disabled:opacity-50">
                {busy ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />} {busy ? "Sending…" : "Send"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
