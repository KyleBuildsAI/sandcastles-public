/**
 * Plan/Act mode state, persisted to ~/.sandcastles/mode.json.
 * Inspired by Cline's Plan/Act duality.
 *
 * Plan mode: read-only, no execution. Default on first run.
 * Act mode:  full execution permitted.
 *
 * The CLI is a thin client - gating logic belongs in the Orchestrator,
 * not here. This module surfaces the mode, persists it, and exposes the
 * value so the chat call can ship it on every request.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export type Mode = "plan" | "act";

interface ModeConfig {
  mode: Mode;
  lastChanged: string; // ISO 8601
}

const CONFIG_DIR = join(homedir(), ".sandcastles");
const CONFIG_PATH = join(CONFIG_DIR, "mode.json");

let cachedMode: Mode = "plan";

export function loadMode(): Mode {
  try {
    if (existsSync(CONFIG_PATH)) {
      const raw = readFileSync(CONFIG_PATH, "utf-8");
      const cfg = JSON.parse(raw) as Partial<ModeConfig>;
      cachedMode = cfg.mode === "act" ? "act" : "plan";
    } else {
      cachedMode = "plan";
    }
  } catch {
    cachedMode = "plan";
  }
  return cachedMode;
}

export function getMode(): Mode {
  return cachedMode;
}

export function setMode(mode: Mode): Mode {
  cachedMode = mode;
  const cfg: ModeConfig = { mode, lastChanged: new Date().toISOString() };
  try {
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf-8");
  } catch {
    // Persistence failure is non-fatal; in-memory cache still updates.
  }
  return cachedMode;
}

// Color palette. Plan = cool blue (deliberate, pre-execution).
// Act  = amber (warm, action). Both rendered as raw ANSI true-color
// to match the existing prompt style (see layout.ts SAND_CHEVRON).
export const MODE_COLORS = {
  plan: "#6BA4C9",
  act:  "#E89B3F",
} as const;

// Padded labels so [PLAN] and [ACT ] both occupy the same width and
// the chevron stays aligned across mode switches.
export const MODE_LABELS = {
  plan: "PLAN",
  act:  "ACT ",
} as const;

const META_GRAY = "\x1b[38;2;102;102;102m"; // #666666 (matches existing dim)
const RESET = "\x1b[0m";

function fgHex(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `\x1b[38;2;${r};${g};${b}m`;
}

/** Render the [PLAN] / [ACT ] badge in color. Brackets dim, label colored. */
export function renderModeBadge(mode: Mode = cachedMode): string {
  const label = MODE_LABELS[mode];
  const colored = `${fgHex(MODE_COLORS[mode])}${label}${RESET}`;
  return `${META_GRAY}[${RESET}${colored}${META_GRAY}]${RESET}`;
}

/** Render just the colored label (no brackets) - for confirmations and banner. */
export function renderModeLabel(mode: Mode = cachedMode): string {
  return `${fgHex(MODE_COLORS[mode])}${MODE_LABELS[mode].trim()}${RESET}`;
}
