# Dependency security and reproducibility

Scope: four npm roots (`services/api`, `services/dashboard`, `cli`,
`tests/playwright`) plus Docker base images. Scanner: `npm audit` (npm 10).
Every root ships a committed lockfile; CI installs with `npm ci` (frozen
lockfile) in `.github/workflows/coverage.yml`.

## Before / after (npm audit)

| Root | Before (crit / high / mod) | After (crit / high / mod) |
|---|---|---|
| services/api | 0 / 4 / 11 | **0 / 0 / 9** |
| services/dashboard | 2 / 6 / 17 | **0 / 1 / 8** |
| cli | 0 / 0 / 0 | 0 / 0 / 0 |
| tests/playwright | 0 / 0 / 0 | 0 / 0 / 0 |

Production-only (`npm audit --omit=dev`): api **0 / 0 / 5**, dashboard
**0 / 0 / 8**. Zero criticals and zero highs ship to production. The one
remaining full-audit high is a dev/build-only transitive with no upstream fix
(below).

## Critical / high findings and remediation

| Package | Sev | Advisory | Affected? | Fix applied |
|---|---|---|---|---|
| xlsx (api + dashboard) | high | Prototype pollution (GHSA-4r6h-8v6p-xvw6), ReDoS (GHSA-5pgg-2g8v-p4x9) | Yes - used for spreadsheet read/preview | Moved off the abandoned npm `0.18.5` to the official SheetJS CDN tarball `0.20.3` (only channel with the fix). tsc + runtime `XLSX.read`/`utils` verified unchanged |
| undici (api, via discord.js) | high | Header injection, cache poisoning, WS DoS, SameSite downgrade | Transitive of discord.js HTTP | npm `override` -> `^6.27.0` |
| undici (dashboard, via jsdom) | high | TLS bypass, header injection | Dev-only (jsdom test env) | npm `override` -> `^7.16.0` |
| tar-fs (api, via prebuild-install/dockerode) | high | Path traversal, symlink escape (GHSA-pq67-2wwv-3xjx et al.) | Transitive; extract paths are trusted, but fixed regardless | npm `override` -> `^2.1.5` |
| react-router-dom (dashboard) | high | turbo-stream RCE (GHSA-49rj-9fvp-4h2h), open redirect, CSRF, `__manifest` DoS | Yes - the app router (shipped) | Bumped `7.14` -> `^7.18.1` (minor). vite build verified |
| vitest / @vitest/coverage-v8 (dashboard) | critical | Vitest UI arbitrary file read+exec (GHSA-5xrq-8626-4rwp) | No - only via `vitest --ui`, which CI/prod never run | Bumped `2.1.9` -> `^4.1.10` (dev-only major; vitest 4 peer-supports vite 8). Verified: prod build, `vitest run`, coverage-v8 summary |
| vite (dashboard) | high | Dev-server path traversal, `fs.deny` bypass | No - vite dev server never runs in CI/prod (static build served by Caddy) | Cleared by the vitest 4 bump above |
| lodash-es (dashboard) | high | `_.template` code injection, prototype pollution in `_.unset`/`_.omit` | **No** - transitive of `@excalidraw/mermaid-to-excalidraw` -> `langium` -> `chevrotain` (a grammar parser); `_.template` is not called with user input | **No fix exists** (lodash-es has published no patched release). Tracked as TODO below |

## Remaining moderates (all major-gated or unpatched transitives - documented, not risky-bumped)

- **api** (9 moderate): `esbuild`/`@esbuild-kit/*` and `drizzle-kit` (audit
  "fix" is a *downgrade* to drizzle-kit 0.18 - refused); `dockerode`+`uuid`
  (fix = dockerode 5 major); `@googleapis/calendar`+`googleapis-common`+`gaxios`
  (fix = calendar 15 major). All are build/tooling or server-side transitives
  with no exercised sink.
- **dashboard** (1 high + 8 moderate): all transitives of the Excalidraw /
  Mermaid diagram tooling (`langium`, `chevrotain`, `nanoid`, `@mermaid-js/parser`).
  Mostly `fixAvailable: false`; the rest need an Excalidraw major.

## Major-version upgrades (TODO - not attempted; review individually)

Do not batch these; each is its own PR (Dependabot is configured to split
majors out).

- [ ] `@googleapis/calendar` 9 -> 15 - https://github.com/googleapis/google-api-nodejs-client/releases (clears gaxios/googleapis-common moderates)
- [ ] `dockerode` 4 -> 5 - https://github.com/apocas/dockerode/releases (clears uuid moderate)
- [ ] `bcryptjs` 2 -> 3 - https://github.com/dcodeIO/bcrypt.js/releases (API is compatible; low risk, just untested here)
- [ ] `@xterm/xterm` 5 -> 6, `@xterm/addon-fit` 0.10 -> 0.11 - https://github.com/xtermjs/xterm.js/releases
- [ ] `@excalidraw/excalidraw` major - https://github.com/excalidraw/excalidraw/releases (only path to the diagram-tool transitive moderates)
- [ ] `lodash-es` high (no fix yet) - watch https://github.com/lodash/lodash/security; if no release lands, an `override` onto a patched `lodash` build is the fallback
- [ ] `@types/node` 22 -> 26, `eslint` 9 -> 10, `c8` 10 -> 11 - dev-only, cosmetic
- [ ] `drizzle-kit`/`esbuild`: keep current (audit's suggested "fix" is a downgrade); revisit when drizzle-kit ships a patched esbuild

## Unused dependencies removed (depcheck, each verified by grep)

- api: `pdfjs-dist` (never imported - PDF extraction uses `pdf-parse`), `node-ensure` (redundant direct listing; still pulled transitively by pdf-parse)
- dashboard: `@assistant-ui/react`, `class-variance-authority` (zero imports)

## Deprecated / unmaintained core packages

- **xlsx (SheetJS)**: the npm package is abandoned; the maintained distribution
  is the SheetJS CDN (now used). If a lighter need arises, `exceljs` is the
  common maintained alternative for read/write.
- **pdf-parse** `1.1.1`: unmaintained (last publish years ago) but stable and
  narrowly used (lazy `pdf-parse/lib/pdf-parse.js`). Replacement if it breaks:
  `unpdf` or `pdfjs-dist` directly.
- **bcryptjs**: maintained; a v3 major is available (TODO above). `bcrypt`
  (native) is faster if build tooling is acceptable in the image.

## Docker base images (pinned to exact patch versions)

`node:22.22.2-alpine` (api Dockerfile), `redis:7.4.8-alpine`,
`caddy:2.9.1-alpine`, `postgres:17.10-alpine` (glitchtip). Already pinned:
`pgvector/pgvector:0.8.2-pg17`, `searxng/searxng:2026.4.29-cba0cffa8`,
`ghcr.io/berriai/litellm:v1.82.3-stable.patch.2`, `glitchtip/glitchtip:v5.1`.
No `:latest` anywhere. Dependabot's `docker` ecosystem tracks these; digest
pinning (`@sha256:...`) is the stronger option if fully immutable builds are
later required.

## Automation

`.github/dependabot.yml`: weekly grouped minor/patch PRs per root, security
advisories open their own PR immediately, majors split out for individual
review. Covers all four npm roots, docker (Dockerfile + compose), and
github-actions.
