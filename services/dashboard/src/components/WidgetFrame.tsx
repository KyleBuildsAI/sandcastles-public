import { useMemo } from "react"

/**
 * Renders a Tier A widget's AI-authored HTML inside a maximally-restricted
 * sandboxed iframe. Clones the chat artifact pattern in
 * chat/voice/SandyArtifactPanel.tsx. `sandbox=""` means no scripts, no
 * same-origin, no forms, no popups: the iframe is a null-origin document that
 * cannot read localStorage/JWT or reach /v1/*. Tier A is "static UI" by design;
 * interactivity belongs to Tier C (a later phase), so disabling scripts here is
 * the intended security boundary, not a limitation to work around.
 */
export default function WidgetFrame({
  uiHtml,
  title,
  className,
}: {
  uiHtml: string
  title: string
  className?: string
}) {
  const srcDoc = useMemo(() => {
    const baseStyle =
      `<style>:root{color-scheme:dark}` +
      `html,body{margin:0;padding:16px;background:#0f0f0f;color:#e4e4e7;` +
      `font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.5}` +
      `a{color:#4DD0E1}img,svg{max-width:100%;height:auto}` +
      `pre,code{background:#1a1a1f;padding:2px 4px;border-radius:3px}` +
      `table{border-collapse:collapse}th,td{border:1px solid #3f3f46;padding:4px 8px}</style>`
    const body = uiHtml || '<p style="opacity:.5">This widget has no UI yet.</p>'
    return `<!doctype html><html><head><meta charset="utf-8">${baseStyle}</head><body>${body}</body></html>`
  }, [uiHtml])

  return (
    <iframe
      title={title}
      sandbox=""
      srcDoc={srcDoc}
      loading="lazy"
      referrerPolicy="no-referrer"
      className={className ?? "w-full h-[60vh] bg-sc-bg-raised border border-sc-border rounded-lg block"}
    />
  )
}
