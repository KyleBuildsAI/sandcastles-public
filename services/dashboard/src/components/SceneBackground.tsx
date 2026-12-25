import { useEffect, useRef } from "react"
import { useSettings } from "../hooks/useSettings"
import { getEngine, coerceParams } from "../lib/backgrounds/registry"
import { readPalette } from "../lib/backgrounds/palette"
import type { Palette, EngineState, EngineParams, BackgroundEngine } from "../lib/backgrounds/types"

/**
 * SceneBackground - the single animated-background layer.
 *
 * A fixed full-viewport canvas mounted once at app root, painting BEHIND all
 * content. It derives its whole palette from the live theme tokens, so the
 * selected engine "fits the environment" in every theme (including AI-generated
 * ones) and re-reads the palette whenever the theme changes. It stays subtle:
 * an `intensity` (0..1) scales every engine's alpha so text/cards stay readable.
 *
 * Off-state is pixel-identical to no background: when engine === "none" the
 * canvas is hidden and `data-sc-bg` is unset, so the body's var(--color-sc-bg)
 * shows exactly as before. When on, `data-sc-bg="on"` makes the shell roots
 * transparent (see index.css) so the motion shows through the gaps. With the
 * fullscreen preference, `data-sc-bg="full"` additionally clears the chrome
 * surfaces (.sc-chrome: sidebar, header, bottom nav) so the animation covers
 * the entire screen.
 *
 * Performance: capped DPR, rAF paused on document.hidden, prefers-reduced-motion
 * freezes to one static frame, and an adaptive frame budget drops to 30fps under
 * load. All engine-agnostic; engines just paint a frame.
 */
export default function SceneBackground() {
  const settings = useSettings()
  const bg = settings.background
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  // Keep the latest config in a ref so the rAF loop reads it without restarting.
  const cfgRef = useRef(bg)
  cfgRef.current = bg

  useEffect(() => {
    const active = bg.engine && bg.engine !== "none" && getEngine(bg.engine) !== null
    if (active) document.documentElement.setAttribute("data-sc-bg", bg.fullscreen ? "full" : "on")
    else document.documentElement.removeAttribute("data-sc-bg")
  }, [bg.engine, bg.fullscreen])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext("2d", { alpha: true })
    if (!ctx) return

    let dpr = Math.min(2, window.devicePixelRatio || 1)
    let cssW = 2, cssH = 2
    let palette: Palette = readPalette()
    let engine: BackgroundEngine | null = null
    let state: EngineState = {}
    let engineKey = ""
    let paramKey = ""
    let startT = 0
    let lastT = 0
    let rafId = 0
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches

    // Adaptive frame skipping: target 60fps, drop to ~30 if frames run long.
    let frameInterval = 0 // ms; 0 = every rAF
    const recent: number[] = []

    // Free the backing store of any offscreen canvases an engine baked into its
    // state before we re-init (engine switch, param/resize/theme change). Setting
    // width/height to 0 releases the buffer immediately instead of waiting on GC,
    // so rapid re-inits (slider drags, AI generation) can't pile up large canvases.
    function disposeState(st: EngineState | null) {
      if (!st) return
      for (const v of Object.values(st)) {
        if (v instanceof HTMLCanvasElement) { v.width = 0; v.height = 0 }
        else if (Array.isArray(v)) for (const c of v) if (c instanceof HTMLCanvasElement) { c.width = 0; c.height = 0 }
      }
    }
    function reinit(e: BackgroundEngine, cfg: { params: EngineParams }) {
      disposeState(state)
      state = e.init(cssW, cssH, coerceParams(e.paramSchema, cfg.params), palette)
    }

    function resize() {
      const r = canvas!.parentElement?.getBoundingClientRect()
      cssW = Math.max(2, Math.round(r?.width ?? window.innerWidth))
      cssH = Math.max(2, Math.round(r?.height ?? window.innerHeight))
      dpr = Math.min(2, window.devicePixelRatio || 1)
      canvas!.width = Math.round(cssW * dpr)
      canvas!.height = Math.round(cssH * dpr)
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0)
      if (engine) reinit(engine, cfgRef.current)
    }

    function ensureEngine() {
      const cfg = cfgRef.current
      const e = getEngine(cfg.engine)
      const pk = JSON.stringify(cfg.params)
      if (!e) { disposeState(state); state = {}; engine = null; engineKey = ""; return }
      if (e.key !== engineKey || pk !== paramKey) {
        engine = e
        engineKey = e.key
        paramKey = pk
        reinit(e, cfg)
        if (startT === 0) startT = performance.now()
      }
    }

    function paintBase() {
      ctx!.globalAlpha = 1
      ctx!.fillStyle = palette.bg
      ctx!.fillRect(0, 0, cssW, cssH)
    }

    function frame(now: number) {
      rafId = requestAnimationFrame(frame)
      const cfg = cfgRef.current
      if (!cfg.engine || cfg.engine === "none") { lastT = now; return }
      if (frameInterval && now - lastT < frameInterval) return
      ensureEngine()
      if (!engine) return

      const tPrev = lastT || now
      let dt = (now - tPrev) / 1000
      lastT = now
      if (dt > 0.05) dt = 0.05
      // global speed is 0..1; map to a gentle time multiplier (0.35..1.65)
      const speedMul = 0.35 + Math.max(0, Math.min(1, cfg.speed ?? 0.35)) * 1.3
      const t = ((now - startT) / 1000) * speedMul

      const params: EngineParams = coerceParams(engine.paramSchema, cfg.params)
      // Cap intensity at the readability ceiling (0.7) for the manual path too,
      // not just AI output, so a slider can never blow out text contrast.
      const intensity = Math.max(0, Math.min(0.7, cfg.intensity ?? 0.4))

      // Measure cost from just before the draw work (NOT the rAF timestamp,
      // which includes vsync->JS latency and would inflate the estimate and
      // latch the governor at 30fps).
      const t0 = performance.now()
      if (!engine.selfClears) paintBase()
      ctx!.globalAlpha = 1
      engine.draw({ ctx: ctx!, w: cssW, h: cssH, t, dt: dt * speedMul, palette, params, intensity, reducedMotion, state })

      if (reducedMotion) { cancelAnimationFrame(rafId); return } // one static frame

      // perf governor: rolling 60-sample average of draw cost.
      const cost = performance.now() - t0
      recent.push(cost)
      if (recent.length >= 60) {
        const avg = recent.reduce((a, b) => a + b, 0) / recent.length
        if (avg > 12 && frameInterval === 0) frameInterval = 1000 / 30
        else if (avg < 6 && frameInterval !== 0) frameInterval = 0
        recent.length = 0
      }
    }

    // Re-bake only when the palette ACTUALLY changed. The MutationObserver
    // fires on any :root style/class mutation (the app toggles classes often);
    // without this guard every unrelated mutation would re-read + re-init the
    // engine (re-baking sprites and resetting particle positions).
    let lastSig = ""
    function refreshPalette() {
      const next = readPalette()
      const sig = next.bg + "|" + next.accent + "|" + next.surface + "|" + next.muted + "|" + next.elevated
      if (sig === lastSig) return
      lastSig = sig
      palette = next
      if (engine) reinit(engine, cfgRef.current)
    }
    lastSig = palette.bg + "|" + palette.accent + "|" + palette.surface + "|" + palette.muted + "|" + palette.elevated
    const onSettings = () => refreshPalette()
    // The theme writes inline style on :root; watch it so we re-derive colors.
    const mo = new MutationObserver(() => refreshPalette())

    function onVisibility() {
      if (document.hidden) {
        cancelAnimationFrame(rafId)
      } else {
        lastT = performance.now()
        rafId = requestAnimationFrame(frame)
      }
    }

    const ro = new ResizeObserver(() => resize())
    ro.observe(canvas.parentElement ?? document.body)
    resize()
    window.addEventListener("sc-settings-changed", onSettings)
    window.addEventListener("storage", onSettings)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] })
    document.addEventListener("visibilitychange", onVisibility)
    rafId = requestAnimationFrame(frame)

    return () => {
      cancelAnimationFrame(rafId)
      ro.disconnect()
      mo.disconnect()
      window.removeEventListener("sc-settings-changed", onSettings)
      window.removeEventListener("storage", onSettings)
      document.removeEventListener("visibilitychange", onVisibility)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-testid="scene-background"
      className="sc-scene-canvas"
    />
  )
}
