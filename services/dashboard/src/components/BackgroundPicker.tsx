import { useEffect, useMemo, useRef, useState } from "react"
import { Sparkles, Loader2, EyeOff, Eye, Trash2, Wand2 } from "../components/lucide"
import { apiFetch } from "../lib/api"
import Switch from "./ui/Switch"
import { useSettingField } from "../hooks/useSettings"
import { ENGINES, getEngine, coerceParams, defaultParams } from "../lib/backgrounds/registry"
import { readPalette } from "../lib/backgrounds/palette"
import type { BackgroundConfig, SavedBackground, EngineParams } from "../lib/backgrounds/types"
import { DEFAULT_BACKGROUND } from "../lib/backgrounds/types"

/**
 * BackgroundPicker - the Appearance control for animated backgrounds.
 *
 * A grid of live, theme-aware previews (None + the 10 engines), a generic param
 * editor built from the selected engine's paramSchema, intensity/speed sliders,
 * an AI "describe a background" generator that maps a prompt onto these same
 * engines (the API returns engine+params, never code), and a saved library that
 * mirrors the saved-themes UX (activate / hide / delete).
 */

function newId(): string {
  try { if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID() } catch { /* */ }
  return `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

/** One small live preview canvas for an engine, animated briefly then frozen. */
function EnginePreview({ engineKey, params, intensity, paletteTick }: { engineKey: string; params: EngineParams; intensity: number; paletteTick: number }) {
  const ref = useRef<HTMLCanvasElement | null>(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const engine = getEngine(engineKey)
    const ctx = canvas.getContext("2d")
    if (!engine || !ctx) {
      if (ctx) { const pal = readPalette(); ctx.fillStyle = pal.bg; ctx.fillRect(0, 0, canvas.width, canvas.height) }
      return
    }
    const w = canvas.width, h = canvas.height
    const pal = readPalette()
    let state = engine.init(w, h, coerceParams(engine.paramSchema, params), pal)
    let raf = 0, start = performance.now(), last = start
    const previewIntensity = Math.min(1, intensity + 0.35) // a touch bolder so the thumb reads
    function frame(now: number) {
      const t = (now - start) / 1000
      let dt = (now - last) / 1000; if (dt > 0.05) dt = 0.05; last = now
      if (!engine!.selfClears) { ctx!.fillStyle = pal.bg; ctx!.fillRect(0, 0, w, h) }
      try { engine!.draw({ ctx: ctx!, w, h, t, dt, palette: pal, params: coerceParams(engine!.paramSchema, params), intensity: previewIntensity, reducedMotion: false, state }) } catch { /* */ }
      if (t < 3) raf = requestAnimationFrame(frame); // animate ~3s then freeze to save CPU
    }
    raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engineKey, JSON.stringify(params), paletteTick])
  return <canvas ref={ref} width={132} height={74} className="w-full h-full block rounded-md" />
}

export default function BackgroundPicker() {
  const [background, setBackground] = useSettingField("background")
  const [savedBackgrounds, setSavedBackgrounds] = useSettingField("savedBackgrounds")
  const [glass, setGlass] = useSettingField("liquidGlass")
  const [prompt, setPrompt] = useState("")
  const [genBusy, setGenBusy] = useState(false)
  const [genError, setGenError] = useState<string | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [paletteTick, setPaletteTick] = useState(0)

  // Re-render previews when the theme changes so they recolor with the app.
  useEffect(() => {
    const bump = () => setPaletteTick((n) => n + 1)
    window.addEventListener("sc-settings-changed", bump)
    const mo = new MutationObserver(bump)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] })
    return () => { window.removeEventListener("sc-settings-changed", bump); mo.disconnect() }
  }, [])

  const activeEngine = background.engine !== "none" ? getEngine(background.engine) : null

  const selectEngine = (key: string) => {
    if (key === "none") { setBackground({ ...background, engine: "none" }); return }
    const e = getEngine(key)
    if (!e) return
    setBackground({ engine: key, params: defaultParams(e), intensity: background.intensity || 0.4, speed: background.speed ?? 0.35, fullscreen: background.fullscreen })
  }
  const setParam = (name: string, value: number | string) => {
    setBackground({ ...background, params: { ...background.params, [name]: value } })
  }
  const setGlobal = (k: "intensity" | "speed", v: number) => setBackground({ ...background, [k]: v })

  const generate = async () => {
    const text = prompt.trim()
    if (!text || genBusy) return
    setGenBusy(true); setGenError(null)
    try {
      const r = await apiFetch<{ label: string; engine: string; params: EngineParams; intensity: number; speed: number; model?: string }>(
        "/v1/appearance/generate-background", { method: "POST", body: JSON.stringify({ prompt: text }) }
      )
      const e = getEngine(r.engine)
      if (!e) throw new Error("the model picked an unknown background")
      const cfg: BackgroundConfig = {
        engine: r.engine,
        params: coerceParams(e.paramSchema, r.params),
        intensity: Math.max(0, Math.min(0.7, r.intensity ?? 0.4)),
        speed: Math.max(0, Math.min(1, r.speed ?? 0.35)),
        fullscreen: background.fullscreen,
      }
      const entry: SavedBackground = { ...cfg, id: newId(), label: r.label || text.slice(0, 40), model: r.model || "balanced", hidden: false, createdAt: Date.now() }
      setSavedBackgrounds([...savedBackgrounds, entry])
      setBackground(cfg)
      setPrompt("")
    } catch (err) {
      setGenError(err instanceof Error ? err.message : "Failed to generate a background")
    } finally {
      setGenBusy(false)
    }
  }

  const activeSavedId = useMemo(() => {
    const key = JSON.stringify({ e: background.engine, p: background.params })
    return savedBackgrounds.find((b) => JSON.stringify({ e: b.engine, p: b.params }) === key)?.id ?? null
  }, [background, savedBackgrounds])
  const visible = savedBackgrounds.filter((b) => showHidden || !b.hidden)
  const hiddenCount = savedBackgrounds.filter((b) => b.hidden).length

  const activateSaved = (b: SavedBackground) => setBackground({ engine: b.engine, params: b.params, intensity: b.intensity, speed: b.speed, fullscreen: background.fullscreen })
  const setHidden = (id: string, hidden: boolean) => setSavedBackgrounds(savedBackgrounds.map((b) => (b.id === id ? { ...b, hidden } : b)))
  const remove = (id: string) => setSavedBackgrounds(savedBackgrounds.filter((b) => b.id !== id))

  const cardCls = (sel: boolean) =>
    `relative rounded-lg border overflow-hidden text-left transition-shadow focus:outline-none ${sel ? "border-white ring-1 ring-white" : "border-sc-border-strong hover:border-sc-dim"}`

  return (
    <div>
      <div className="flex items-center gap-1.5 mb-0.5">
        <Wand2 size={13} className="text-sc-dim" />
        <label className="text-sm font-medium text-white">Animated background</label>
      </div>
      <p className="text-xs text-sc-dim mb-2 leading-relaxed">
        A subtle motion layer behind the whole app. Every design derives its colors from your active theme, so it always fits. Stays low-contrast for readability.
      </p>

      <div className="grid grid-cols-3 sm:grid-cols-4 gap-2" role="radiogroup" aria-label="Animated background">
        <button type="button" role="radio" aria-checked={background.engine === "none"} onClick={() => selectEngine("none")}
          className={`${cardCls(background.engine === "none")} h-[74px] flex items-center justify-center bg-sc-bg`}>
          <span className="text-xs text-sc-muted">Off</span>
        </button>
        {ENGINES.map((e) => {
          const sel = background.engine === e.key
          return (
            <button key={e.key} type="button" role="radio" aria-checked={sel} onClick={() => selectEngine(e.key)} title={e.blurb} className={cardCls(sel)}>
              <div className="h-[74px] bg-sc-bg">
                <EnginePreview engineKey={e.key} params={sel ? background.params : defaultParams(e)} intensity={background.intensity} paletteTick={paletteTick} />
              </div>
              <div className="absolute bottom-0 inset-x-0 px-1.5 py-0.5 text-[10px] font-medium text-white bg-gradient-to-t from-black/70 to-transparent truncate">{e.name}</div>
            </button>
          )
        })}
      </div>

      {activeEngine && (
        <div className="mt-3 rounded-lg border border-sc-border bg-sc-bg-raised p-3 space-y-2.5">
          <div className="text-xs text-sc-muted">{activeEngine.name} - {activeEngine.blurb}</div>
          <Slider label="Intensity" value={background.intensity} min={0.1} max={0.7} step={0.05} onChange={(v) => setGlobal("intensity", v)} />
          <Slider label="Speed" value={background.speed} min={0} max={1} step={0.05} onChange={(v) => setGlobal("speed", v)} />
          <div className="flex items-center gap-2 pt-0.5">
            <div className="flex-1 min-w-0">
              <label htmlFor="bg-fullscreen-toggle" className="block text-xs text-sc-dim">Full screen</label>
              <p className="text-[11px] text-sc-meta leading-snug">Run the animation behind the sidebar and header too, edge to edge. Off = content panels only.</p>
            </div>
            <Switch
              id="bg-fullscreen-toggle"
              checked={background.fullscreen}
              onCheckedChange={(v) => setBackground({ ...background, fullscreen: v })}
              ariaLabel="Full screen background"
            />
          </div>
          <details className="text-xs">
            <summary className="cursor-pointer text-sc-muted hover:text-sc-text">Customize {activeEngine.name}</summary>
            <div className="mt-2 space-y-2">
              {activeEngine.paramSchema.map((spec) => {
                const cur = coerceParams(activeEngine.paramSchema, background.params)[spec.name]
                if (spec.type === "enum") {
                  return (
                    <div key={spec.name} className="flex items-center justify-between gap-2">
                      <span className="text-sc-dim">{spec.label}</span>
                      <select value={String(cur)} onChange={(e) => setParam(spec.name, e.target.value)}
                        className="bg-sc-surface border border-sc-border rounded px-1.5 py-1 text-sc-text-bright text-xs">
                        {(spec.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
                      </select>
                    </div>
                  )
                }
                return <Slider key={spec.name} label={spec.label} value={cur as number} min={spec.min ?? 0} max={spec.max ?? 1} step={spec.step ?? 0.05} onChange={(v) => setParam(spec.name, v)} />
              })}
            </div>
          </details>
        </div>
      )}

      {/* Liquid glass - frosts the sidebars/menus (and optionally the whole
          content area) so the animated background refracts through them.
          Composes with whatever background is selected above. */}
      <div className="mt-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-1.5">
              <Wand2 size={13} className="text-sc-dim" />
              <label htmlFor="glass-toggle" className="text-sm font-medium text-white">Liquid glass</label>
            </div>
            <p className="text-xs text-sc-dim mt-0.5 leading-relaxed">
              Frosted, refractive sidebars and menus that show the background through them. Pairs best with an animated background above.
            </p>
          </div>
          <Switch
            id="glass-toggle"
            checked={glass.enabled}
            onCheckedChange={(v) => setGlass({ ...glass, enabled: v })}
            ariaLabel="Liquid glass"
          />
        </div>
        {glass.enabled && (
          <div className="mt-2 rounded-lg border border-sc-border bg-sc-bg-raised p-3 space-y-2.5">
            <Slider
              label="Sidebars & menus"
              value={glass.chrome}
              min={0} max={1} step={0.05}
              onChange={(v) => setGlass({ ...glass, chrome: v })}
            />
            <div>
              <Slider
                label="Panels & content"
                value={glass.panels}
                min={0} max={1} step={0.05}
                onChange={(v) => setGlass({ ...glass, panels: v })}
              />
              <p className="text-[11px] text-sc-meta leading-snug mt-0.5">
                0% keeps the main content over the raw animation. Higher frosts the whole content area - heavier on large screens.
              </p>
            </div>
          </div>
        )}
      </div>

      <div className="mt-3">
        <label htmlFor="ai-bg" className="text-sm font-medium text-white mb-0.5 flex items-center gap-1.5">
          <Sparkles size={13} /> Generate a background with AI
        </label>
        <p className="text-xs text-sc-dim mb-2 leading-relaxed">
          Describe a vibe and the AI picks the best of the 10 designs and tunes it. Colors always come from your theme.
        </p>
        <div className="flex items-center gap-2">
          <input id="ai-bg" value={prompt} onChange={(e) => setPrompt(e.target.value)} maxLength={300}
            onKeyDown={(e) => { if (e.key === "Enter") void generate() }} disabled={genBusy}
            placeholder="northern lights, calm dust, server mesh, gentle rain..."
            className="flex-1 min-w-0 bg-sc-bg border border-sc-border rounded px-2.5 py-1.5 text-sm text-sc-text placeholder:text-sc-meta focus:outline-none focus:border-sc-accent" />
          <button type="button" onClick={() => void generate()} disabled={genBusy || !prompt.trim()}
            className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">
            {genBusy ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}{genBusy ? "Generating..." : "Generate"}
          </button>
        </div>
        {genError && <p className="text-xs text-sc-error mt-1.5">{genError}</p>}
      </div>

      {savedBackgrounds.length > 0 && (
        <div className="mt-3">
          <div className="flex items-center justify-between mb-1.5">
            <label className="text-sm font-medium text-white">Saved backgrounds</label>
            {hiddenCount > 0 && (
              <button type="button" onClick={() => setShowHidden((v) => !v)} className="text-xs text-sc-muted hover:text-sc-text-bright">
                {showHidden ? "Hide hidden" : `Show hidden (${hiddenCount})`}
              </button>
            )}
          </div>
          <ul className="space-y-1.5">
            {visible.map((b) => {
              const e = getEngine(b.engine)
              return (
                <li key={b.id} className={`flex items-center gap-2 rounded-lg border p-1.5 ${b.id === activeSavedId ? "border-white" : "border-sc-border"} ${b.hidden ? "opacity-60" : ""}`}>
                  <button type="button" onClick={() => activateSaved(b)} className="w-[64px] h-[36px] shrink-0 rounded overflow-hidden bg-sc-bg" title={`Apply ${b.label}`}>
                    <EnginePreview engineKey={b.engine} params={b.params} intensity={b.intensity} paletteTick={paletteTick} />
                  </button>
                  <button type="button" onClick={() => activateSaved(b)} className="flex-1 min-w-0 text-left text-sm text-sc-text-bright truncate" title={b.label}>{b.label}</button>
                  <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-sc-elevated text-sc-muted border border-sc-border">{e?.name ?? b.engine}</span>
                  {b.id === activeSavedId && <span className="shrink-0 text-[10px] text-sc-accent font-medium">Active</span>}
                  <button type="button" onClick={() => setHidden(b.id, !b.hidden)} title={b.hidden ? "Un-hide" : "Hide"} className="shrink-0 p-1 rounded text-sc-dim hover:text-sc-text-bright">
                    {b.hidden ? <Eye size={13} /> : <EyeOff size={13} />}
                  </button>
                  <button type="button" onClick={() => remove(b.id)} title="Delete" className="shrink-0 p-1 rounded text-sc-dim hover:text-red-400"><Trash2 size={13} /></button>
                </li>
              )
            })}
          </ul>
        </div>
      )}

      <button type="button" onClick={() => setBackground({ ...DEFAULT_BACKGROUND, fullscreen: background.fullscreen })} className="mt-2 text-xs text-sc-muted hover:text-sc-text-bright underline">
        Turn off background
      </button>
    </div>
  )
}

function Slider({ label, value, min, max, step, onChange }: { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void }) {
  return (
    <label className="flex items-center gap-2 text-xs">
      <span className="w-20 shrink-0 text-sc-dim">{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(parseFloat(e.target.value))} className="flex-1 accent-sc-accent" />
      <span className="w-8 text-right tabular-nums text-sc-muted">{value.toFixed(2)}</span>
    </label>
  )
}
