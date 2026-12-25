/**
 * WorkstationManager - tracks the gaming workstation's reachability.
 *
 * The workstation is opportunistic infrastructure: SandCastles uses it when
 * Alex has it powered on and routes around it otherwise. We do NOT power it
 * on (no Wake-on-LAN), put it to sleep (no SSH suspend), or hold it awake
 * (no idle timer). The only thing this module does is poll LM Studio every
 * 30 seconds and expose the current reachability so the router can decide
 * whether to route a request locally or fall back.
 *
 *   AVAILABLE   - last ping in <PING_TIMEOUT_MS> succeeded
 *   UNAVAILABLE - last ping failed or hasn't run yet
 *
 * Singleton - one instance per orchestrator process.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { childLogger } from "./observability/pino-logger.js";

const wmLog = childLogger({ component: "workstation" });

export type WorkstationAvailability = "AVAILABLE" | "UNAVAILABLE";

interface WorkstationConfig {
  workstation: {
    tailscale_hostname: string | null;
    tailscale_ipv4: string | null;
    lm_studio_port: number;
  };
  lm_studio: { default_model: string | null; available_models: string[] };
}

const DEFAULT_CONFIG_PATH = process.env.WORKSTATION_CONFIG_PATH
  ?? join(process.cwd(), "config", "workstation.json");

const PING_TIMEOUT_MS = 3_000;
const PING_INTERVAL_MS = 30_000;
const DEFAULT_WAIT_TIMEOUT_MS = 5_000;

function loadConfig(path: string = DEFAULT_CONFIG_PATH): WorkstationConfig {
  let raw: string;
  try { raw = readFileSync(path, "utf-8"); }
  catch (err) { throw new Error(`workstation.json not found at ${path}: ${err instanceof Error ? err.message : err}`); }
  const cfg = JSON.parse(raw) as WorkstationConfig;
  const w = cfg.workstation;
  const required: Array<[string, unknown]> = [
    ["tailscale_ipv4", w.tailscale_ipv4],
    ["lm_studio_port", w.lm_studio_port],
  ];
  const missing = required.filter(([, v]) => v == null || v === "").map(([k]) => k);
  if (missing.length > 0) {
    throw new Error(`workstation.json missing required fields: ${missing.join(", ")}`);
  }
  return cfg;
}

export class WorkstationManager extends EventEmitter {
  private availability: WorkstationAvailability = "UNAVAILABLE";
  private config: WorkstationConfig;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastPingAt: string | null = null;

  constructor(opts?: { configPath?: string }) {
    super();
    this.config = loadConfig(opts?.configPath);
  }

  /** Initialize. Pings once to set the initial availability and starts the ping loop. */
  async initialize(): Promise<void> {
    await this.runPing();
    this.startPingLoop();
    if (this.availability === "AVAILABLE") {
      // One-shot foot-gun check: surface any models LM Studio has resident
      // at startup. Manually-loaded models (`lms load <model>`) are exempt
      // from Auto-Evict and silently shadow JIT routing for every other
      // identifier - the Phase 5 Test 2 failure was caused by exactly this.
      // We can't tell from /v1/models alone whether a model was JIT-loaded
      // or manually loaded, so the warning is informational: it surfaces
      // the loaded set so a contributor can decide whether each entry was
      // intentional.
      this.warnAtStartup().catch((err) => {
        wmLog.warn({ err }, "startup foot-gun check failed");
      });
    }
  }

  /** One-shot startup probe of LM Studio's loaded-models list. Logs a
   *  structured warning naming any models LM Studio has RESIDENT in VRAM,
   *  with a one-line reminder that manually-loaded models shadow JIT
   *  routing.
   *
   *  Uses LM Studio's native `/api/v0/models` endpoint which exposes a
   *  per-row `state: "loaded" | "not-loaded"` field. The OpenAI-compatible
   *  `/v1/models` endpoint cannot be trusted for this purpose - it
   *  reports either the loaded set or the full downloaded set depending
   *  on overall state, which produces false positives when nothing is
   *  resident. Falls back to no-op if `/api/v0/models` is unavailable
   *  (older LM Studio versions).
   *
   *  No-op if zero models are loaded. */
  async warnAtStartup(): Promise<void> {
    const w = this.config.workstation;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), PING_TIMEOUT_MS);
    let loaded: string[] = [];
    try {
      const res = await fetch(`http://${w.tailscale_ipv4}:${w.lm_studio_port}/api/v0/models`, { signal: ctrl.signal });
      if (res.status !== 200) return; // older LM Studio without /api/v0; skip
      const body = await res.json() as { data?: Array<{ id?: string; state?: string }> };
      loaded = (body.data ?? [])
        .filter((m) => m.state === "loaded")
        .map((m) => m.id ?? "")
        .filter(Boolean);
    } catch { return; }
    finally { clearTimeout(t); }
    if (loaded.length === 0) return;
    wmLog.warn({
      models: loaded,
      note: "If any of these were manually loaded with `lms load`, they are exempt from Auto-Evict and will shadow JIT routing for every other model identifier. Use `lms unload --all` to clear, or document deliberate `lms load <model> --ttl 0` exceptions.",
    }, "lm_studio_models_loaded_at_startup");
    this.emit("models-resident-at-startup", { models: loaded });
  }

  isAvailable(): boolean { return this.availability === "AVAILABLE"; }
  getAvailability(): WorkstationAvailability { return this.availability; }
  getConfig(): WorkstationConfig { return this.config; }
  getLastPingAt(): string | null { return this.lastPingAt; }

  /** Fetch the list of models LM Studio currently has resident in VRAM
   *  via the native `/api/v0/models` endpoint (per-row `state` field).
   *  Returns [] on any error or if the workstation is unavailable. */
  async getLoadedModels(): Promise<string[]> {
    if (this.availability !== "AVAILABLE") return [];
    const w = this.config.workstation;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), PING_TIMEOUT_MS);
    try {
      const res = await fetch(`http://${w.tailscale_ipv4}:${w.lm_studio_port}/api/v0/models`, { signal: ctrl.signal });
      if (res.status !== 200) return [];
      const body = await res.json() as { data?: Array<{ id?: string; state?: string }> };
      return (body.data ?? [])
        .filter((m) => m.state === "loaded")
        .map((m) => m.id ?? "")
        .filter(Boolean);
    } catch {
      return [];
    } finally {
      clearTimeout(t);
    }
  }

  /** Force an immediate ping and update availability. Use to re-evaluate
   * outside the regular 30s loop (e.g. after a manual config change). */
  async refreshAvailability(): Promise<WorkstationAvailability> {
    await this.runPing();
    return this.availability;
  }

  /**
   * Wait up to `timeoutMs` for the workstation to be AVAILABLE. Returns true
   * as soon as a ping succeeds, false on timeout. Cheap when already
   * available - returns synchronously without an extra ping.
   */
  async waitForAvailable(timeoutMs: number = DEFAULT_WAIT_TIMEOUT_MS): Promise<boolean> {
    if (this.availability === "AVAILABLE") return true;
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await this.ping()) {
        this.setAvailability("AVAILABLE");
        return true;
      }
      const remaining = timeoutMs - (Date.now() - start);
      if (remaining <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(1_000, remaining)));
    }
    return false;
  }

  /** Probe LM Studio. Source of truth for "is the workstation reachable." */
  async ping(): Promise<boolean> {
    const w = this.config.workstation;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), PING_TIMEOUT_MS);
    try {
      const res = await fetch(`http://${w.tailscale_ipv4}:${w.lm_studio_port}/v1/models`, {
        signal: ctrl.signal,
      });
      return res.status === 200;
    } catch {
      return false;
    } finally {
      clearTimeout(t);
    }
  }

  private async runPing(): Promise<void> {
    const reachable = await this.ping();
    this.lastPingAt = new Date().toISOString();
    this.setAvailability(reachable ? "AVAILABLE" : "UNAVAILABLE");
  }

  private startPingLoop(): void {
    this.stopPingLoop();
    this.pingTimer = setInterval(() => {
      this.runPing().catch((err) => {
        wmLog.error({ err }, "ping loop error");
      });
    }, PING_INTERVAL_MS);
    this.pingTimer.unref();
  }

  private stopPingLoop(): void {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }

  private setAvailability(next: WorkstationAvailability): void {
    if (this.availability === next) return;
    const prev = this.availability;
    this.availability = next;
    wmLog.info({ from: prev, to: next }, `workstation availability ${prev} -> ${next}`);
    this.emit("availability-change", { from: prev, to: next, at: new Date().toISOString() });
  }

  shutdown(): void {
    this.stopPingLoop();
  }
}

let _instance: WorkstationManager | null = null;
export function getWorkstationManager(): WorkstationManager {
  if (!_instance) {
    _instance = new WorkstationManager();
  }
  return _instance;
}
