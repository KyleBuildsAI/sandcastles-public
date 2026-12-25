/**
 * SandyArtifactStage - the BLENDED, majority-screen presentation of a
 * Sandy visual artifact (the non-"standardized" presentations).
 *
 * Mounted at the SandyOverlay root (an overlay layer, z-40 - above the
 * body content, BELOW the full-screen wave z-55 so the wave reveals
 * INTO the chosen style, and below the menu z-60). Renders the SAME
 * artifact (markdown / sandboxed html|svg iframe) but in one of four
 * edge-FEATHERED, rounded, premium surfaces - NO hard rectangle. The
 * iframe srcDoc uses a TRANSPARENT background so the content blends
 * into the surface (paired with the server suffix telling the model to
 * emit transparent/dark backgrounds).
 *
 * Four styles (see VISUAL_PRESENTATIONS):
 *   glass-overlay      - frosted glass surface, backdrop blur, soft edges.
 *   ambient-bleed      - crisp visual over a blurred color-bled copy of
 *                        itself (Apple-Music now-playing); edges feather
 *                        into the bleed.
 *   vignette-immersion - fills most of the screen, edges vignette/feather
 *                        into the dark environment, no border.
 *   floating-depth     - elevated rounded card, soft outer glow, edges
 *                        fade into the backdrop.
 *
 * Feathering is done with CSS mask-image (radial gradient) so every
 * style fades into the environment instead of ending in a hard box.
 * pointer-events: the stage root is transparent to taps; only the frame
 * + dismiss button are interactive, so the circle behind stays tappable.
 */
import { useMemo } from "react"
import { X } from "../../components/lucide"
import ReactMarkdown from "react-markdown"
import type { SandyThemeTokens } from "./useSandyTheme"

export type SandyVisualStyle =
  | "standardized" | "glass-overlay" | "ambient-bleed" | "vignette-immersion" | "floating-depth"

// Only Ambient Bleed is offered in the menu (per product decision). The other
// styles' render paths below are kept intact so any legacy stored value still
// renders, but they're no longer selectable.
export const VISUAL_PRESENTATIONS: ReadonlyArray<{ id: SandyVisualStyle; label: string; desc: string }> = [
  { id: "ambient-bleed",      label: "Ambient Bleed",      desc: "Visual over a blurred copy of itself; edges melt in." },
]

type StageStyle = Exclude<SandyVisualStyle, "standardized">

interface Props {
  visual: { format: "html" | "markdown" | "svg"; content: string } | null
  meta?: { model?: string; latencyMs?: number } | null
  intent?: string | null
  style: StageStyle
  tokens: SandyThemeTokens
  onDismiss?: () => void
}

// Transparent-background iframe shell so artifact content blends into
// the feathered surface (no opaque white/dark box of its own).
/** True when the visual is essentially a single image (little other content),
 *  so we can size it to fit the screen instead of treating it as a document. */
function isImageVisual(visual: NonNullable<Props["visual"]>): boolean {
  if (visual.format === "markdown") return false
  const c = visual.content
  if (!/<img\b/i.test(c)) return false
  const textLen = c.replace(/<img[^>]*>/gi, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().length
  return textLen < 120; // mostly just the image (+ maybe a short caption)
}

function buildSrcDoc(visual: NonNullable<Props["visual"]>, isImage: boolean): string {
  if (visual.format === "markdown") return ""
  // Image mode: center the image and scale it to FIT the frame (contain) so the
  // whole thing is visible with no scrolling or panning, whatever its size.
  const imageCss = `
    html, body { margin:0; padding:0; height:100%; width:100%; background:transparent; overflow:hidden; }
    body { display:flex; align-items:center; justify-content:center; position:relative; }
    img, svg, picture, video { max-width:100%; max-height:100%; width:auto; height:auto; object-fit:contain; display:block; margin:auto; }`
  const docCss = `
    html, body { margin:0; padding:14px; background:transparent; color:#e9e9ee;
      font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; font-size:13px; line-height:1.5; }
    a { color:#93c5fd; } img, svg { max-width:100%; height:auto; }
    pre, code { background: rgba(255,255,255,.06); padding:2px 4px; border-radius:4px; }
    table { border-collapse:collapse; } th, td { border:1px solid rgba(255,255,255,.18); padding:4px 8px; }`
  const base = `<style>:root { color-scheme: dark; }${isImage ? imageCss : docCss}</style>`
  return `<!doctype html><html><head><meta charset="utf-8">${base}</head><body>${visual.content}</body></html>`
}

export default function SandyArtifactStage({ visual, meta, intent, style, tokens, onDismiss }: Props) {
  const isImage = useMemo(() => (visual ? isImageVisual(visual) : false), [visual])
  const srcDoc = useMemo(() => (visual ? buildSrcDoc(visual, isImage) : ""), [visual, isImage])
  if (!visual) return null
  const isMd = visual.format === "markdown"
  const bleed = style === "ambient-bleed"

  return (
    <div
      className="sandy-stage"
      data-style={style}
      role="region"
      aria-label="Sandy visual presentation"
      style={{ ["--acc" as string]: tokens.accent, ["--glow" as string]: tokens.glow, ["--core" as string]: tokens.core }}
    >
      <style>{`
        .sandy-stage { position: absolute; inset: 0; z-index: 40; display: grid; place-items: center;
          padding: 3vh 3vw; pointer-events: none; animation: sandy-stage-in 320ms ease-out both; }
        @keyframes sandy-stage-in { from { opacity: 0; transform: scale(0.98); } to { opacity: 1; transform: none; } }
        .sandy-stage-frame { position: relative; pointer-events: auto; overflow: hidden;
          width: min(1100px, 94vw); height: min(82vh, 1000px); border-radius: 30px;
          will-change: transform, opacity; }
        /* Photo mode: a single image fills a large frame, scaled to fit the
           screen (no scroll/pan) with no edge feathering so the whole image
           is visible whatever its aspect ratio. */
        .sandy-stage-frame[data-image="true"] {
          width: min(1700px, 96vw); height: min(94vh, 1300px); border-radius: 16px;
          -webkit-mask-image: none !important; mask-image: none !important; background: transparent; }
        .sandy-stage-body, .sandy-stage-frame > iframe { width: 100%; height: 100%; border: 0; display: block; background: transparent; }
        .sandy-stage-body { overflow: auto; padding: 22px 26px; color: #e9e9ee; }
        .sandy-stage-bleed { position: absolute; inset: -12%; width: 124%; height: 124%; border: 0;
          filter: blur(46px) saturate(1.7) brightness(0.75); transform: scale(1.25); opacity: 0.85;
          pointer-events: none; }
        .sandy-stage-dismiss { position: absolute; top: 12px; right: 12px; z-index: 3; pointer-events: auto;
          width: 30px; height: 30px; display: grid; place-items: center; border-radius: 9999px;
          background: rgba(10,10,12,0.55); color: #d4d4d8; border: 1px solid rgba(255,255,255,.14); }
        .sandy-stage-dismiss:hover { color: #fff; background: rgba(30,30,36,0.75); }
        .sandy-stage-meta { position: absolute; left: 14px; bottom: 12px; z-index: 3; pointer-events: none;
          font-size: 10px; letter-spacing: .03em; color: var(--acc); opacity: .8; }

        /* ── Glass Overlay ── */
        .sandy-stage[data-style="glass-overlay"] .sandy-stage-frame {
          background: color-mix(in srgb, var(--acc) 8%, rgba(12,14,20,0.55));
          backdrop-filter: blur(26px) saturate(1.35); -webkit-backdrop-filter: blur(26px) saturate(1.35);
          box-shadow: inset 0 0 0 1px rgba(255,255,255,.10), 0 24px 70px rgba(0,0,0,.5);
          -webkit-mask-image: radial-gradient(130% 130% at 50% 50%, #000 80%, transparent 100%);
                  mask-image: radial-gradient(130% 130% at 50% 50%, #000 80%, transparent 100%); }

        /* ── Ambient Bleed ── */
        .sandy-stage[data-style="ambient-bleed"] .sandy-stage-frame {
          background: transparent;
          -webkit-mask-image: radial-gradient(120% 120% at 50% 50%, #000 66%, transparent 100%);
                  mask-image: radial-gradient(120% 120% at 50% 50%, #000 66%, transparent 100%); }
        .sandy-stage[data-style="ambient-bleed"] .sandy-stage-body { backdrop-filter: blur(2px); }

        /* ── Vignette Immersion ── */
        .sandy-stage[data-style="vignette-immersion"] .sandy-stage-frame {
          width: min(1100px, 95vw); height: min(84vh, 940px); background: transparent; border-radius: 40px;
          -webkit-mask-image: radial-gradient(105% 105% at 50% 50%, #000 50%, transparent 96%);
                  mask-image: radial-gradient(105% 105% at 50% 50%, #000 50%, transparent 96%); }

        /* ── Floating Depth ── */
        .sandy-stage[data-style="floating-depth"] .sandy-stage-frame {
          background: linear-gradient(160deg, rgba(20,22,30,0.92), rgba(8,9,13,0.92));
          box-shadow: 0 40px 90px -20px color-mix(in srgb, var(--glow) 60%, transparent),
                      0 0 0 1px rgba(255,255,255,.07), inset 0 1px 0 rgba(255,255,255,.06);
          transform: translateY(-1%);
          -webkit-mask-image: radial-gradient(125% 125% at 50% 45%, #000 78%, transparent 100%);
                  mask-image: radial-gradient(125% 125% at 50% 45%, #000 78%, transparent 100%); }

        @media (prefers-reduced-motion: reduce) { .sandy-stage { animation: none; } }
      `}</style>

      {/* Ambient Bleed: a blurred, scaled copy of the SAME artifact fills
          the backdrop; the crisp frame's mask feathers into it. */}
      {bleed && !isMd ? (
        <iframe className="sandy-stage-bleed" sandbox="" srcDoc={srcDoc} aria-hidden="true" tabIndex={-1} title="" />
      ) : null}
      {bleed && isMd ? (
        <div className="sandy-stage-bleed sandy-stage-body" aria-hidden="true"
             style={{ overflow: "hidden" }}>{visual.content.slice(0, 600)}</div>
      ) : null}

      <div className="sandy-stage-frame" data-image={isImage ? "true" : undefined}>
        {onDismiss ? (
          <button type="button" className="sandy-stage-dismiss" onClick={onDismiss} aria-label="Dismiss visual" title="Dismiss">
            <X size={15} />
          </button>
        ) : null}
        {isMd ? (
          <div className="sandy-stage-body prose prose-invert prose-sm max-w-none"><ReactMarkdown>{visual.content}</ReactMarkdown></div>
        ) : (
          <iframe
            title="Sandy visual artifact"
            sandbox=""
            srcDoc={srcDoc}
            loading="lazy"
            referrerPolicy="no-referrer"
          />
        )}
        {meta?.model ? (
          <div className="sandy-stage-meta">
            {meta.model}{typeof meta.latencyMs === "number" ? ` · ${(meta.latencyMs / 1000).toFixed(1)}s` : ""}
            {intent ? ` · ${intent}` : ""}
          </div>
        ) : null}
      </div>
    </div>
  )
}
