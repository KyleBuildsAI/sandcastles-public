// Animated background engine contract.
//
// Every engine derives its entire palette from the live theme tokens
// (--color-sc-*), so the same engine "fits the environment" in any theme,
// including AI-generated ones. Engines are parameterized and self-describing:
// the manager runs them, the Settings UI builds controls from `paramSchema`,
// and the AI generate-background validator clamps prompt output against the
// same schema. Nothing here reads arbitrary code - the AI only ever picks an
// engine key and tunes its declared params.

/** A theme palette snapshot read from the CSS custom properties on :root. */
export interface Palette {
  bg: string;
  surface: string;
  elevated: string;
  border: string;
  borderStrong: string;
  text: string;
  muted: string;
  accent: string;
  accentHover: string;
  /** Parsed RGB triples for cheap per-frame math (no per-pixel hex parsing). */
  rgb: {
    bg: [number, number, number];
    surface: [number, number, number];
    elevated: [number, number, number];
    accent: [number, number, number];
    text: [number, number, number];
    muted: [number, number, number];
  };
  /** True when bg is light (luminance high) so engines can flip their deltas. */
  isLight: boolean;
}

export type ParamType = "number" | "enum";

export interface ParamSpec {
  name: string;
  type: ParamType;
  /** Numeric bounds (inclusive) for type "number". */
  min?: number;
  max?: number;
  step?: number;
  /** Allowed values for type "enum". */
  options?: string[];
  default: number | string;
  /** One-line hint shown in the UI and given to the AI mapper. */
  label: string;
}

export type EngineParams = Record<string, number | string>;

/** Per-run mutable state an engine keeps between frames (pools, offscreen
 *  caches, accumulators). Created by init(), owned by the manager. */
export type EngineState = Record<string, unknown>;

export interface DrawContext {
  ctx: CanvasRenderingContext2D;
  /** CSS-pixel viewport size (the manager handles DPR scaling). */
  w: number;
  h: number;
  /** Seconds since the engine started (monotonic, pauses with the page). */
  t: number;
  /** Seconds since the previous frame, clamped (0..~0.05). */
  dt: number;
  palette: Palette;
  params: EngineParams;
  /** Global 0..1 visibility multiplier; engines scale their alpha by this so
   *  the background always stays subtle and readable behind UI. */
  intensity: number;
  /** When true (prefers-reduced-motion), draw ONE static frame and stop. */
  reducedMotion: boolean;
  state: EngineState;
}

export interface BackgroundEngine {
  key: string;
  name: string;
  /** Short description shown in the picker and given to the AI mapper. */
  blurb: string;
  paramSchema: ParamSpec[];
  /** Allocate per-run state (pools, offscreen canvases) sized to the viewport.
   *  Called on mount, on resize, and on param changes that affect counts. */
  init(w: number, h: number, params: EngineParams, palette: Palette): EngineState;
  /** Paint one frame. The manager clears/fills the bg token first unless the
   *  engine opts out via `selfClears`. */
  draw(d: DrawContext): void;
  /** When true the engine fully paints every frame (incl. its own clear); the
   *  manager skips the base fill. Trails/fades need this. */
  selfClears?: boolean;
}

/** The persisted selection: which engine + its tuned params + global knobs. */
export interface BackgroundConfig {
  engine: string; // engine key, or "none"
  params: EngineParams;
  intensity: number; // 0..1
  speed: number; // 0.25..2 global time multiplier
  /** When true the app chrome (sidebar, header, bottom nav) goes transparent
   *  too, so the animation covers the entire screen instead of just the
   *  content panels. A display preference, not part of a design: switching
   *  engines or applying a saved background keeps the current value. */
  fullscreen: boolean;
}

export interface SavedBackground extends BackgroundConfig {
  id: string;
  label: string;
  model: string; // provenance for AI-generated ones, or "preset"
  hidden: boolean;
  createdAt: number;
}

export const DEFAULT_BACKGROUND: BackgroundConfig = {
  engine: "none",
  params: {},
  intensity: 0.4,
  speed: 0.35, // 0..1; the manager maps it to a time multiplier
  fullscreen: false,
};
