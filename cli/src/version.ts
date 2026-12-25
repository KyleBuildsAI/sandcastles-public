import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

let cached: string | null = null;

export function getCliVersion(): string {
  if (cached !== null) return cached;
  try {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);
    // From dist/version.js → ../package.json
    const pkgPath = join(__dirname, "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: string };
    cached = pkg.version ?? "0.0.0";
  } catch {
    // fire-and-forget
    cached = "0.0.0";
  }
  return cached;
}
