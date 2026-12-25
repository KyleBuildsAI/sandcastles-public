import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const CONFIG_DIR = join(homedir(), ".sandcastles");
export const CONFIG_PATH = join(CONFIG_DIR, "config.json");

export interface SandcastlesConfig {
  apiUrl?: string;
  insecureTls?: boolean;
}

export function loadConfig(): SandcastlesConfig {
  try {
    if (existsSync(CONFIG_PATH)) {
      return JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as SandcastlesConfig;
    }
  } catch { /* ignore - corrupt or unreadable config falls back to defaults */ }
  return {};
}

export function saveConfig(config: SandcastlesConfig): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf-8");
}

// Resolution order: explicit override → SANDCASTLES_API_URL env → config file
// → localhost fallback. Matches the existing client.ts behavior plus the new
// config-file layer.
export function resolveApiUrl(override?: string): string {
  if (override) return override;
  if (process.env.SANDCASTLES_API_URL) return process.env.SANDCASTLES_API_URL;
  const config = loadConfig();
  if (config.apiUrl) return config.apiUrl;
  return "http://localhost:3100";
}

export function shouldSkipTlsVerification(override?: boolean): boolean {
  if (override !== undefined) return override;
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") return true;
  return loadConfig().insecureTls === true;
}
