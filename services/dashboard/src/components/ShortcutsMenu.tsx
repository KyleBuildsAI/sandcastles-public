/**
 * ShortcutsMenu - global keyboard shortcuts + the menu that lists them.
 *
 * Self-contained: renders the header trigger button, registers one global
 * keydown listener, and renders the modal. Navigation is a "g then <key>"
 * sequence (see lib/shortcuts.ts); "?" opens this menu; Esc closes it. Keys are
 * ignored while an input/textarea/contenteditable is focused so they never
 * interfere with typing.
 */
import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useNavigate } from "react-router-dom"
import { Keyboard, X } from "../components/lucide"
import { GOTO, SHORTCUT_GROUPS } from "../lib/shortcuts"

function isTyping(el: EventTarget | null): boolean {
  const t = el as HTMLElement | null
  if (!t || !t.tagName) return false
  return t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable
}

function Kbd({ children }: { children: string }) {
  return (
    <kbd className="inline-flex items-center justify-center min-w-[1.5rem] px-1.5 py-0.5 rounded border border-sc-border bg-sc-elevated text-xs font-mono text-sc-text-bright shadow-sm">
      {children}
    </kbd>
  )
}

export default function ShortcutsMenu() {
  const [open, setOpen] = useState(false)
  const navigate = useNavigate()
  const gActive = useRef(false)
  const gTimer = useRef<number | null>(null)

  useEffect(() => {
    const clearG = () => { gActive.current = false; if (gTimer.current) { clearTimeout(gTimer.current); gTimer.current = null } }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { setOpen(false); clearG(); return }
      // Don't hijack keys while typing or when a modifier is held.
      if (isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === "?") { e.preventDefault(); setOpen((o) => !o); clearG(); return }
      // Second key of a "g <key>" sequence.
      if (gActive.current) {
        clearG()
        const dest = GOTO[e.key.toLowerCase()]
        if (dest) { e.preventDefault(); setOpen(false); navigate(dest.to) }
        return
      }
      if (e.key === "g") {
        gActive.current = true
        gTimer.current = window.setTimeout(clearG, 1500)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => { window.removeEventListener("keydown", onKey); clearG() }
  }, [navigate])

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="Keyboard shortcuts (?)"
        aria-label="Keyboard shortcuts"
        className="w-9 h-9 flex items-center justify-center rounded-full text-sc-muted hover:text-white hover:bg-sc-hover transition-colors"
      >
        <Keyboard size={18} />
      </button>

      {open && createPortal(
        // Portal to <body>: the header has a backdrop-filter (sc-chrome), which
        // makes it the containing block for `fixed` children - so an inline
        // overlay gets trapped in the ~56px header strip and clips at the top.
        // Rendering at body level lets `fixed inset-0` fill the real viewport.
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4"
          onClick={() => setOpen(false)}
        >
          <div
            role="dialog"
            aria-label="Keyboard shortcuts"
            className="w-full max-w-lg max-h-[80vh] overflow-y-auto rounded-2xl border border-sc-border-strong bg-sc-bg-raised shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 px-5 py-3 border-b border-sc-border sticky top-0 bg-sc-bg-raised">
              <Keyboard size={16} className="text-sc-accent" />
              <h2 className="text-sm font-semibold text-sc-text-bright">Keyboard shortcuts</h2>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close"
                className="ml-auto w-7 h-7 flex items-center justify-center rounded-full text-sc-muted hover:text-white hover:bg-sc-hover"
              >
                <X size={15} />
              </button>
            </div>
            <div className="p-5 space-y-5">
              {SHORTCUT_GROUPS.map((g) => (
                <div key={g.group}>
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-sc-meta mb-2">{g.group}</div>
                  <div className="space-y-1">
                    {g.rows.map((r) => (
                      <div key={r.label} className="flex items-center justify-between py-1">
                        <span className="text-sm text-sc-text">{r.label}</span>
                        <span className="flex items-center gap-1">
                          {r.keys.map((k, i) => (
                            <span key={i} className="flex items-center gap-1">
                              {i > 0 && <span className="text-[10px] text-sc-dim">then</span>}
                              <Kbd>{k}</Kbd>
                            </span>
                          ))}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              <p className="text-[11px] text-sc-dim pt-1 border-t border-sc-border">
                Tip: press <Kbd>g</Kbd> then a letter to jump between pages. Shortcuts are disabled while typing.
              </p>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}
