import { defineConfig, type Plugin } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { readFileSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"

const pkg = JSON.parse(readFileSync("./package.json", "utf-8")) as { version: string }

// Stamp dist/sw.js with a build hash (derived from the emitted index.html, which
// references the content-hashed entry bundle). Every meaningful build produces a
// new worker the browser detects, activates, and reloads clients onto - see the
// service worker and the controllerchange listener in main.tsx.
function stampServiceWorker(): Plugin {
  return {
    name: "stamp-service-worker",
    apply: "build",
    closeBundle() {
      try {
        const html = readFileSync("dist/index.html", "utf-8")
        const build = createHash("sha256").update(html).digest("hex").slice(0, 12)
        const sw = readFileSync("dist/sw.js", "utf-8")
        writeFileSync("dist/sw.js", sw.replace(/__BUILD__/g, build))
      } catch {
        // No dist/sw.js or dist/index.html (non-standard build): nothing to stamp.
      }
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), stampServiceWorker()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    // Sandy (the /voice surface) ships ON for this instance. This default
    // lives in COMMITTED config because relying on the untracked
    // .env.production alone meant any build from a fresh worktree/clone
    // silently dropped the flag - the /voice route vanished from the
    // bundle and the page went black. Env still wins when explicitly set.
    "import.meta.env.VITE_SANDY_ENABLED": JSON.stringify(process.env.VITE_SANDY_ENABLED ?? "true"),
  },
  build: {
    outDir: "dist",
    sourcemap: false,
  },
  server: {
    proxy: {
      "/v1": "http://localhost:3100",
      "/ws": { target: "ws://localhost:3100", ws: true },
      "/health": "http://localhost:3100",
    },
  },
})
