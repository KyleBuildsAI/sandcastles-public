import { defineConfig } from "vitest/config"
import react from "@vitejs/plugin-react"

// Dashboard test suite: React component tests run in jsdom via Testing
// Library; pure-logic suites (e.g. src/sandy) run fine here too. Coverage is
// whole-codebase (coverage.all) so untested files count against the total.
export default defineConfig({
  plugins: [react()],
  // The root tsconfig.json is references-only (no compilerOptions.jsx), so
  // esbuild tsconfig discovery falls back to the CLASSIC JSX transform
  // (React.createElement) and every component test dies with "React is not
  // defined". Pin the automatic runtime explicitly - same as the app build.
  esbuild: { jsx: "automatic" },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    coverage: {
      provider: "v8",
      all: true,
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/*.{test,spec}.{ts,tsx}",
        "src/test/**",
        "src/main.tsx",
        "src/**/*.d.ts",
        "src/vite-env.d.ts",
      ],
      reporter: ["text-summary", "json-summary"],
    },
  },
})
