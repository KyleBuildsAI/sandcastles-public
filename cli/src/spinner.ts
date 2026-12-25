/**
 * SandCastles spinner - three-cycle animated progress indicator.
 *
 * Contract: docs/SPINNER_SPEC.md
 * Verbs:    docs/VERB_BANK.md
 *
 * No external dependencies. Raw ANSI true-color. Writes to stderr.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// ===== Types =====

export type CycleName = "tower" | "tide" | "flag";

export interface Cycle {
  glyphs: string[];
  tick_ms: number;
  description: string;
}

export interface SpinnerConfig {
  cycles: { tower: Cycle; tide: Cycle; flag: Cycle };
  verbs: string[];
  verb_rotation_ms: number;
  shimmer_tick_ms: number;
  glyph_color: string;
  verb_color: string;
  meta_color: string;
  done_color: string;
  show_tokens: boolean;
  token_rounding: number;
  enabled: boolean;
}

// ===== Defaults =====

export const DEFAULT_CONFIG: SpinnerConfig = {
  cycles: {
    tower: {
      glyphs: ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█", "▇", "▆", "▅", "▄", "▃", "▂"],
      tick_ms: 90,
      description: "Sandcastle built up and washed down. Waiting on model.",
    },
    tide: {
      glyphs: ["∼", "∽", "≈", "≋", "≈", "∽"],
      tick_ms: 110,
      description: "Gentle wave. Tokens streaming in.",
    },
    flag: {
      glyphs: ["╱", "│", "╲", "│"],
      tick_ms: 130,
      description: "Pennant waving. Tool execution.",
    },
  },
  verbs: [
    "Sambas", "Sandcastles", "Sashays", "Savors", "Scaffolds",
    "Scampers", "Scatters", "Scavenges", "Schemes", "Scintillates",
    "Scoops", "Scours", "Scrambles", "Scribbles", "Scrounges",
    "Scrubs", "Sculpts", "Scurries", "Searches", "Seasons",
    "Serenades", "Shakes", "Shapes", "Shatters", "Shells",
    "Shenanigans", "Shimmers", "Shimmies", "Shipwrecks", "Shivers",
    "Shores", "Showboats", "Shuffles", "Sidesteps", "Sifts",
    "Simmers", "Sizzles", "Skedaddles", "Skewers", "Skims",
    "Skips", "Skitters", "Skulks", "Skyrockets", "Slaloms",
    "Slathers", "Sleuths", "Slides", "Slinks", "Slithers",
    "Sloshes", "Slurps", "Smacks", "Smolders", "Smooshes",
    "Snacks", "Snafus", "Snakes", "Snickers", "Snorkels",
    "Snowballs", "Snuggles", "Soars", "Somersaults", "Sorts",
    "Sparkles", "Speculates", "Spins", "Spirals", "Splashes",
    "Splats", "Splooshes", "Sprawls", "Sprinkles", "Sprints",
    "Spritzes", "Sprouts", "Squiggles", "Squishes", "Stacks",
    "Stampedes", "Stargazes", "Steams", "Steeps", "Stews",
    "Stirs", "Stitches", "Strategizes", "Strides", "Strolls",
    "Struts", "Summits", "Surfs", "Surges", "Swaggers",
    "Swashbuckles", "Sways", "Sweeps", "Swells", "Swirls",
    "Swivels", "Swoops", "Swooshes", "Synthesizes",
  ],
  verb_rotation_ms: 3500,
  shimmer_tick_ms: 50,
  glyph_color: "#E6B800",
  verb_color: "#4DD0E1",
  meta_color: "#666666",
  done_color: "#7FE3A5",
  show_tokens: true,
  token_rounding: 50,
  enabled: true,
};

// ===== Config load / save =====

const CONFIG_DIR = join(homedir(), ".sandcastles");
const CONFIG_PATH = join(CONFIG_DIR, "spinner.json");

function deepMerge(defaults: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...defaults };
  for (const key of Object.keys(defaults)) {
    if (key in overrides) {
      const dv = defaults[key];
      const ov = overrides[key];
      if (dv && ov && typeof dv === "object" && typeof ov === "object" && !Array.isArray(dv) && !Array.isArray(ov)) {
        result[key] = deepMerge(dv as Record<string, unknown>, ov as Record<string, unknown>);
      } else {
        result[key] = ov;
      }
    }
  }
  return result;
}

export function loadConfig(): SpinnerConfig {
  try {
    if (!existsSync(CONFIG_PATH)) {
      mkdirSync(CONFIG_DIR, { recursive: true });
      writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2), "utf-8");
      return { ...DEFAULT_CONFIG };
    }
    const raw = readFileSync(CONFIG_PATH, "utf-8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return deepMerge(DEFAULT_CONFIG as unknown as Record<string, unknown>, parsed) as unknown as SpinnerConfig;
  } catch (err) {
    process.stderr.write(`[spinner] config warning: ${err instanceof Error ? err.message : String(err)}\n`);
    return { ...DEFAULT_CONFIG };
  }
}

// ===== ANSI helpers =====

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const h = hex.replace("#", "");
  return {
    r: parseInt(h.substring(0, 2), 16),
    g: parseInt(h.substring(2, 4), 16),
    b: parseInt(h.substring(4, 6), 16),
  };
}

function fg(r: number, g: number, b: number): string {
  return `\x1b[38;2;${r};${g};${b}m`;
}

function fgHex(hex: string): string {
  const { r, g, b } = hexToRgb(hex);
  return fg(r, g, b);
}

const RESET = "\x1b[0m";
const CLEAR_LINE = "\x1b[2K\x1b[1G";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const BOLD = "\x1b[1m";

function formatTokens(n: number): string {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// ===== Spinner class =====

export class Spinner {
  public tokens: number = 0;

  private cycle: Cycle;
  private cycleName: CycleName;
  private verb: string;
  private startTime: number = 0;
  private config: SpinnerConfig;
  private tickInterval?: ReturnType<typeof setInterval>;
  private verbInterval?: ReturnType<typeof setInterval>;
  private running: boolean = false;
  private stream: NodeJS.WriteStream;
  private exitHandler?: () => void;
  private sigintHandler?: () => void;

  constructor(cycleName: CycleName, config?: Partial<SpinnerConfig>, stream?: NodeJS.WriteStream) {
    this.config = config
      ? (deepMerge(DEFAULT_CONFIG as unknown as Record<string, unknown>, config as Record<string, unknown>) as unknown as SpinnerConfig)
      : loadConfig();
    this.cycleName = cycleName;
    this.cycle = this.config.cycles[cycleName];
    this.verb = this.pickVerb();
    this.stream = stream ?? process.stderr;
  }

  private pickVerb(): string {
    const verbs = this.config.verbs;
    if (verbs.length === 0) return "Sandcastles";
    return verbs[Math.floor(Math.random() * verbs.length)];
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.startTime = Date.now();

    // Accessibility: no animation when disabled
    if (!this.config.enabled) {
      this.stream.write(`● ${this.verb}\n`);
      return;
    }

    this.stream.write(HIDE_CURSOR);

    // Install cleanup handlers
    this.exitHandler = () => {
      if (this.running) this.stopInternal();
    };
    this.sigintHandler = () => {
      this.stopInternal();
      process.exit(130);
    };
    process.on("exit", this.exitHandler);
    process.on("SIGINT", this.sigintHandler);

    // Render loop (shimmer tick)
    this.tickInterval = setInterval(() => {
      try { this.render(); } catch { this.stopInternal(); }
    }, this.config.shimmer_tick_ms);

    // Verb rotation
    this.verbInterval = setInterval(() => {
      try { this.rotateVerb(); } catch { /* swallow */ }
    }, this.config.verb_rotation_ms);

    // Initial render
    try { this.render(); } catch { /* swallow */ }
  }

  /**
   * Stop the spinner.
   * - string finalMessage: print completion line with that message.
   * - undefined: print completion line with "Done".
   * - null: silent stop - clear the spinner line, restore cursor, print nothing.
   */
  stop(finalMessage?: string | null): void {
    if (!this.running) return;
    this.stopInternal(finalMessage);
  }

  private stopInternal(finalMessage?: string | null): void {
    this.running = false;

    if (this.tickInterval) { clearInterval(this.tickInterval); this.tickInterval = undefined; }
    if (this.verbInterval) { clearInterval(this.verbInterval); this.verbInterval = undefined; }

    // Remove handlers
    if (this.exitHandler) { process.removeListener("exit", this.exitHandler); this.exitHandler = undefined; }
    if (this.sigintHandler) { process.removeListener("SIGINT", this.sigintHandler); this.sigintHandler = undefined; }

    // Silent stop: clear spinner line and restore cursor, no completion line.
    if (finalMessage === null) {
      if (this.config.enabled) {
        this.stream.write(CLEAR_LINE + SHOW_CURSOR);
      }
      return;
    }

    const elapsed = Math.floor((Date.now() - this.startTime) / 1000);
    const doneColor = fgHex(this.config.done_color);
    const metaColor = fgHex(this.config.meta_color);

    let completionLine = `${doneColor}●${RESET} ${finalMessage ?? "Done"} in ${elapsed}s`;
    if (this.config.show_tokens) {
      completionLine += `${metaColor} · ${formatTokens(this.tokens)} tokens${RESET}`;
    }

    if (this.config.enabled) {
      this.stream.write(CLEAR_LINE + completionLine + "\n" + SHOW_CURSOR);
    } else {
      this.stream.write(completionLine + "\n");
    }
  }

  private render(): void {
    if (!this.running) return;

    const elapsed = Date.now() - this.startTime;
    const elapsedSec = Math.floor(elapsed / 1000);

    // Glyph: computed from elapsed time, not a separate counter
    const glyphIdx = Math.floor(elapsed / this.cycle.tick_ms) % this.cycle.glyphs.length;
    const glyph = this.cycle.glyphs[glyphIdx];

    // Shimmer phase: ~1.1 sweeps per second, wraps at 1.0
    const phase = ((elapsed / 1000) * 1.1) % 1.0;

    // Build shimmered verb
    const verb = this.verb;
    const n = Math.max(verb.length - 1, 1);
    let shimmered = "";
    for (let i = 0; i < verb.length; i++) {
      const dist = Math.abs((i / n) - phase);
      const brightness = Math.round(255 - Math.min(dist, 1.0) * 115);
      shimmered += fg(brightness, brightness, brightness) + verb[i];
    }
    shimmered += RESET;

    // Meta info
    const metaColor = fgHex(this.config.meta_color);
    const roundedTokens = Math.floor(this.tokens / this.config.token_rounding) * this.config.token_rounding;

    let meta = `${metaColor}(${elapsedSec}s`;
    if (this.config.show_tokens) {
      meta += ` · ↓ ${formatTokens(roundedTokens)} tokens`;
    }
    meta += ` · esc to interrupt)${RESET}`;

    const glyphColor = fgHex(this.config.glyph_color);
    const line = `${CLEAR_LINE}${glyphColor}${glyph}${RESET} ${shimmered}${metaColor}…${RESET} ${meta}`;
    this.stream.write(line);
  }

  private rotateVerb(): void {
    this.verb = this.pickVerb();
  }
}

// ===== Convenience helpers =====

export async function withSpinner<T>(
  cycleName: CycleName,
  fn: (s: Spinner) => Promise<T> | T,
  opts?: { finalMessage?: string | null },
): Promise<T> {
  const s = new Spinner(cycleName);
  s.start();
  try {
    const result = await fn(s);
    s.stop(opts?.finalMessage);
    return result;
  } catch (err) {
    s.stop(null); // silent stop on error - caller handles error display
    throw err;
  }
}

export const thinking = <T>(fn: (s: Spinner) => Promise<T> | T, o?: { finalMessage?: string | null }): Promise<T> =>
  withSpinner("tower", fn, o);

export const streaming = <T>(fn: (s: Spinner) => Promise<T> | T, o?: { finalMessage?: string | null }): Promise<T> =>
  withSpinner("tide", fn, o);

export const tooling = <T>(fn: (s: Spinner) => Promise<T> | T, o?: { finalMessage?: string | null }): Promise<T> =>
  withSpinner("flag", fn, o);
