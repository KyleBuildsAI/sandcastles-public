// Pure validation for AI-generated animated backgrounds. Kept dependency-free so
// it can be unit-tested without the route's app graph.
//
// The LLM never writes code: generate-background returns a small JSON object that
// SELECTS one of the 10 engine keys and TUNES its declared params + globals. This
// catalog mirrors the dashboard engine paramSchemas (services/dashboard/src/lib/
// backgrounds) so the server clamps to exactly the same ranges. A hallucinated
// engine or out-of-range value can never reach the canvas.

interface NumParam { name: string; type: "number"; min: number; max: number; default: number }
interface EnumParam { name: string; type: "enum"; options: string[]; default: string }
type Param = NumParam | EnumParam;
interface EngineDef { key: string; concept: string; params: Param[] }

const n = (name: string, min: number, max: number, def: number): NumParam => ({ name, type: "number", min, max, default: def });
const e = (name: string, options: string[], def: string): EnumParam => ({ name, type: "enum", options, default: def });

export const BG_ENGINES: EngineDef[] = [
  { key: "drift-field", concept: "calm soft motes drifting like dust in a sunbeam (the default; subtle, alive)", params: [n("density", 0, 1, 0.4), n("speed", 0, 1, 0.35), n("scale", 0.5, 2, 1), n("sway", 0, 1, 0.5), e("direction", ["up", "down", "left", "right", "radial"], "up")] },
  { key: "aurora-veil", concept: "slow curtains of soft light, a muted aurora / lava lamp", params: [n("bands", 2, 6, 4), n("speed", 0, 1, 0.3), n("scale", 0.3, 1, 0.6), e("orientation", ["vertical", "horizontal", "diagonal"], "vertical"), n("colorMix", 0, 1, 0.4)] },
  { key: "constellation", concept: "drifting nodes linked by faint lines, a living network mesh (server/agent vibe)", params: [n("density", 0, 1, 0.4), n("linkDist", 0.1, 1, 0.5), n("speed", 0, 1, 0.3), n("pulse", 0, 1, 0.25), n("lineWeight", 0.5, 1.5, 0.75)] },
  { key: "grid-pulse", concept: "a faint blueprint grid with light pulses scanning across it (technical/CAD)", params: [n("cell", 16, 96, 40), n("speed", 0, 1, 0.35), n("pulseCount", 1, 3, 1), e("axis", ["horizontal", "vertical", "both", "diagonal"], "horizontal"), n("lineWeight", 0.5, 1.5, 0.75)] },
  { key: "contour-flow", concept: "slowly morphing topographic contour lines, a living elevation map", params: [n("levels", 2, 6, 4), n("scale", 0.3, 1, 0.5), n("speed", 0, 1, 0.3), n("warp", 0, 1, 0.4), n("accentLevel", 0, 5, 1)] },
  { key: "rain-trails", concept: "fine streaks falling like soft rain on glass / gentle data-rain", params: [n("density", 0, 1, 0.4), n("speed", 0, 1, 0.4), n("trail", 0, 1, 0.5), e("direction", ["down", "up", "left", "right"], "down"), n("accentFraction", 0, 0.3, 0.08)] },
  { key: "breathing-gradient", concept: "an almost-static wash that slowly brightens and dims (most minimal, text-friendly)", params: [n("speed", 0, 1, 0.3), n("contrast", 0, 1, 0.4), e("shape", ["radial", "linear", "corner"], "radial"), n("wander", 0, 1, 0.3), n("accentTint", 0, 0.25, 0.1)] },
  { key: "orbits", concept: "faint concentric rings with satellites and a radar sweep (monitoring/scheduling)", params: [n("rings", 1, 5, 3), n("satellites", 0, 12, 5), n("speed", 0, 1, 0.3), n("sweep", 0, 1, 0.2), n("eccentricity", 0, 0.5, 0.15)] },
  { key: "plasma-mist", concept: "soft cloudy plasma roiling with barely-there color (best to show off the theme)", params: [n("blobs", 3, 9, 6), n("speed", 0, 1, 0.3), n("scale", 0.5, 2, 1), n("colorMix", 0, 1, 0.4), n("softness", 0, 1, 0.6)] },
  { key: "sand-strata", concept: "slowly rippling horizontal dunes / sedimentary layers (a nod to SandCastles)", params: [n("layers", 3, 8, 5), n("amplitude", 0, 1, 0.4), n("speed", 0, 1, 0.25), n("scale", 0.3, 1, 0.5), n("accentSeam", 0, 1, 0.2)] },
];

const BY_KEY = new Map(BG_ENGINES.map((x) => [x.key, x]));

// Keyword -> engine fallback when the model returns an out-of-allowlist key.
const KEYWORDS: Array<[RegExp, string]> = [
  [/aurora|northern|curtain|lava|veil/i, "aurora-veil"],
  [/network|mesh|node|graph|constellation|connect|web/i, "constellation"],
  [/grid|blueprint|cad|graph.?paper|scan|matrix.?grid|technical/i, "grid-pulse"],
  [/topo|contour|elevation|isobar|height.?map/i, "contour-flow"],
  [/rain|matrix|streak|drip|drizzle|data.?rain/i, "rain-trails"],
  [/minimal|ambient|glow|breath|subtle|calm.?glow/i, "breathing-gradient"],
  [/radar|orbit|satellite|sonar|ring|planet|orrery/i, "orbits"],
  [/fog|mist|plasma|cloud|dreamy|ink|smoke|nebula/i, "plasma-mist"],
  [/sand|dune|desert|strata|sediment|layer|wave|ripple/i, "sand-strata"],
  [/dust|float|particle|mote|star|space|cosmos|snow|firefl/i, "drift-field"],
];

function routeEngine(raw: unknown, prompt: string): string {
  if (typeof raw === "string" && BY_KEY.has(raw)) return raw;
  const hay = `${typeof raw === "string" ? raw : ""} ${prompt}`;
  for (const [re, key] of KEYWORDS) if (re.test(hay)) return key;
  return "drift-field";
}

export interface GeneratedBackground {
  engine: string;
  params: Record<string, number | string>;
  intensity: number;
  speed: number;
  label: string;
}

/** Build the catalog block for the system prompt. */
export function backgroundCatalogText(): string {
  return BG_ENGINES.map((def) => {
    const ps = def.params.map((p) => p.type === "number" ? `${p.name}(${p.min}..${p.max}, def ${p.default})` : `${p.name}[${p.options.join("|")}], def ${p.default}`).join(", ");
    return `- ${def.key}: ${def.concept}\n  params: ${ps}`;
  }).join("\n");
}

const INTENSITY_CAP = 0.7; // readability bound: AI can't blow out contrast

export function validateBackground(parsed: unknown, prompt: string, label: string): GeneratedBackground {
  const obj = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  const engineKey = routeEngine(obj.engine, prompt);
  const def = BY_KEY.get(engineKey)!;
  const inParams = (obj.params && typeof obj.params === "object" ? obj.params : {}) as Record<string, unknown>;
  const params: Record<string, number | string> = {};
  for (const p of def.params) {
    const raw = inParams[p.name];
    if (p.type === "number") {
      let v = typeof raw === "number" ? raw : typeof raw === "string" ? parseFloat(raw) : NaN;
      if (!Number.isFinite(v)) v = p.default;
      params[p.name] = Math.min(p.max, Math.max(p.min, v));
    } else {
      params[p.name] = typeof raw === "string" && p.options.includes(raw) ? raw : p.default;
    }
  }
  let intensity = typeof obj.intensity === "number" ? obj.intensity : 0.4;
  if (!Number.isFinite(intensity)) intensity = 0.4;
  intensity = Math.min(INTENSITY_CAP, Math.max(0.1, intensity));
  let speed = typeof obj.speed === "number" ? obj.speed : 0.35;
  if (!Number.isFinite(speed)) speed = 0.35;
  speed = Math.min(1, Math.max(0, speed));
  const rationale = typeof obj.rationale === "string" ? obj.rationale.trim() : "";
  const finalLabel = (typeof obj.label === "string" && obj.label.trim()) ? obj.label.trim().slice(0, 40) : (label || rationale || engineKey).slice(0, 40);
  return { engine: engineKey, params, intensity, speed, label: finalLabel };
}
