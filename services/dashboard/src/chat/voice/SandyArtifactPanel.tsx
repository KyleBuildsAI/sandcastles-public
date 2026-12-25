/**
 * SandyArtifactPanel - renders a self-contained visual artifact that
 * Sandy returned alongside her spoken reply on a `visual_assist` turn.
 *
 * Three formats:
 *   - "markdown": rendered with react-markdown (already a dashboard
 *                 dep, no `rehype-raw`, so HTML inside markdown stays
 *                 escaped).
 *   - "html":     rendered inside a sandboxed <iframe srcDoc>
 *                 with `sandbox="allow-same-origin"` REMOVED - i.e.
 *                 `sandbox=""` opaque sandbox. The iframe is denied
 *                 same-origin / scripts / forms / popups / top-nav.
 *                 This contains arbitrary model-emitted HTML in an
 *                 origin-less sandbox; even if the model returns
 *                 `<script>fetch('/admin/...')</script>` it can't
 *                 reach the dashboard's API.
 *   - "svg":      same sandboxed iframe as html. Pure SVG is safe
 *                 inline, but iframe-wrapping avoids special-casing.
 *
 * Why iframe and not `dangerouslySetInnerHTML`:
 * - `dangerouslySetInnerHTML` runs inside the dashboard origin and
 *   would let the model exfiltrate the operator's JWT (localStorage),
 *   call `/v1/*` endpoints, etc. The sandboxed iframe is in a
 *   null-origin context where `localStorage` is empty and `fetch()`
 *   can't see SandCastles cookies.
 *
 * Operator-side: a small × button dismisses the artifact. Disconnect
 * also clears it (in useSandyPipeline.disconnect).
 */
import { useMemo } from "react"
import { X, FileText, Code, Image } from "../../components/lucide"
import ReactMarkdown from "react-markdown"

export type SandyVisualFormat = "html" | "markdown" | "svg"

interface Props {
  visual: { format: SandyVisualFormat; content: string } | null
  intent?: string | null
  onDismiss?: () => void
  /** Which smart model produced this visual + its latency (ms). Shown as
   *  a small caption in the panel header ("<model> · N.Ns"). */
  meta?: { model?: string; latencyMs?: number } | null
}

const FORMAT_ICONS: Record<SandyVisualFormat, React.ReactNode> = {
  markdown: <FileText size={11} className="text-sky-400" />,
  html:     <Code size={11} className="text-orange-400" />,
  svg:      <Image size={11} className="text-emerald-400" />,
}

export default function SandyArtifactPanel({ visual, intent, onDismiss, meta }: Props) {
  // The reveal "theater" (wave sweep + ocean sound) now lives at the
  // overlay level as a FULL-SCREEN layer (SandyWaveReveal, triggered by
  // SandyOverlay off artifactSignature). The panel itself just does a
  // quiet fade-in - which doubles as the prefers-reduced-motion
  // fallback, since the overlay skips the full-screen wave under
  // reduced-motion.
  // Build the iframe srcDoc once per visual change. For "svg" we wrap
  // in a minimal HTML shell; for raw "html" we trust the model wrote
  // a self-contained fragment.
  const srcDoc = useMemo(() => {
    if (!visual) return ""
    if (visual.format === "markdown") return ""
    const baseStyle = `<style>
      :root { color-scheme: dark; }
      html, body { margin: 0; padding: 12px; background: #0f0f0f; color: #e4e4e7;
                   font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
                   font-size: 13px; line-height: 1.5; }
      a { color: #93c5fd; }
      img, svg { max-width: 100%; height: auto; }
      pre, code { background: #1a1a1f; padding: 2px 4px; border-radius: 3px; }
      table { border-collapse: collapse; }
      th, td { border: 1px solid #3f3f46; padding: 4px 8px; }
    </style>`
    if (visual.format === "svg") {
      return `<!doctype html><html><head><meta charset="utf-8">${baseStyle}</head><body>${visual.content}</body></html>`
    }
    // html: assume the model produced a fragment; still wrap so our
    // base style applies and unconditionally has <!doctype>.
    return `<!doctype html><html><head><meta charset="utf-8">${baseStyle}</head><body>${visual.content}</body></html>`
  }, [visual])

  if (!visual) return null

  return (
    <div
      role="region"
      aria-label="Sandy visual artifact"
      // Width is now controlled by the parent (SandyOverlay caps at
      // max-w-2xl inside the left column); we fill the column.
      className="w-full mt-2 rounded-lg border border-sc-border bg-sc-bg-raised/90 overflow-hidden text-xs text-sc-text-secondary"
      style={{ pointerEvents: "auto", animation: "sandy-artifact-fade-in 240ms ease-out both" }}
    >
      <style>{`
        @keyframes sandy-artifact-fade-in {
          from { opacity: 0; transform: translateY(4px); }
          to   { opacity: 1; transform: translateY(0); }
        }
      `}</style>
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-sc-border bg-sc-row">
        <div className="flex items-center gap-2 text-[10px] uppercase tracking-wide text-sc-muted">
          {FORMAT_ICONS[visual.format]}
          <span>{visual.format}</span>
          {intent ? <span className="text-sc-meta">· {intent}</span> : null}
          {/* Which smart model produced this visual + latency. */}
          {meta?.model ? (
            <span className="normal-case opacity-80" style={{ color: "var(--sandy-accent)" }}>
              · {meta.model}{typeof meta.latencyMs === "number" ? ` · ${(meta.latencyMs / 1000).toFixed(1)}s` : ""}
            </span>
          ) : null}
        </div>
        {onDismiss ? (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss visual"
            title="Dismiss"
            className="w-6 h-6 flex items-center justify-center rounded text-sc-muted hover:text-white hover:bg-sc-elevated"
          >
            <X size={12} />
          </button>
        ) : null}
      </div>

      {visual.format === "markdown" ? (
        <div className="px-3 py-2 max-h-[56vh] overflow-y-auto prose prose-invert prose-sm max-w-none">
          {/* react-markdown without rehype-raw: any raw <html> in the
              markdown stays escaped. Tables / lists / code blocks / GFM
              base behavior is preserved. */}
          <ReactMarkdown>{visual.content}</ReactMarkdown>
        </div>
      ) : (
        <iframe
          title="Sandy visual artifact"
          // Empty sandbox => maximum restriction: no scripts, no
          // same-origin, no forms, no popups, no top navigation, no
          // pointer lock, no presentation, no orientation lock, no
          // downloads. Static layout + inline CSS only.
          sandbox=""
          srcDoc={srcDoc}
          loading="lazy"
          referrerPolicy="no-referrer"
          className="w-full h-[56vh] bg-sc-bg-raised border-0 block"
        />
      )}
    </div>
  )
}
