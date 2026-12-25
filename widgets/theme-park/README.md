# Sundrop Springs - isometric theme-park widget

A complete, self-contained isometric theme-park simulation game that ships as a
SandCastles **Tier C widget** (slug `theme-park`). Place paths, rides, stalls and
scenery; guests spawn, queue, ride, snack, litter and review the park; manage
money, cleanliness and happiness up a 1-to-5-star unlock ladder with a golden-gate
finale. Every visual asset is generated in code (canvas painters baked into a
sprite atlas at boot); all audio is WebAudio synthesis. No external assets, no
libraries, no build-time dependencies.

## Why the layout looks like this

The widget runtime is a **null-origin sandboxed iframe** served from
`/v1/widgets/c/theme-park` with a strict CSP, which means:

| Constraint | Consequence here |
|---|---|
| `script-src 'unsafe-inline'` only | one inline `<script>`, no externals, no Workers |
| `media-src` blocked | sound is synthesized via WebAudio oscillators/noise |
| null origin | `localStorage` **throws**; saves are copy-paste export codes |
| server interpolates `\{\{path\}\}` in ui_html | source must never contain a double-curly sequence (build tripwire enforces) |
| 60vh-to-fullscreen host frame | canvas follows a ResizeObserver; `applyCanvasState()` is the only place that sizes/flags contexts |

## Files

| Path | What |
|---|---|
| `src/markup.html` | widget DOM + all UI CSS |
| `src/10-core.js` | constants, palette, seeded PRNG, color math, WebAudio kit, camera, input |
| `src/20-art.js` | atlas/packer, painter helpers, terrain/path/scenery/stall painters |
| `src/21-art2.js` | ride painters (carousel, teacups, swinger, ferris, manor, drop tower, coaster), guests, icons |
| `src/30-world.js` | building catalog, tile arrays, map gen, chunked ground cache, placement |
| `src/40-sim.js` | distance fields, guest AI, queues, ride cycles, janitors, ducks, economy, rating, save codec |
| `src/50-render.js` | render loop, unified shadow pass, depth sort, sub-sprites, particles, governor |
| `src/60-ui.js` | toolbar/shelves/inspector/modals, goals, toasts, boot choreography, main loop |
| `build.mjs` | concatenates `src/` into `dev.html` (full doc mirroring the server wrapper + CSP meta) |

## Build

```bash
node widgets/theme-park/build.mjs   # writes dev.html
```

Open `dev.html` in a browser to play it. To install it, create a Tier C widget in
the dashboard and paste everything between the `<body>` tags of `dev.html`.

## Engine notes

48x48 tile grid (2:1 iso diamonds, 64x32 at zoom 1). Ground renders from 36
cached 8x8-tile chunk canvases per zoom step (dirty-flagged; water re-stamps on a
600ms timer). Sprites are parametric painters vector-re-rendered into a packed
atlas per discrete zoom (0.5/0.75/1/1.5/2) so blits stay 1:1. Sim is a fixed
30Hz accumulator with render interpolation; guest movement uses per-POI BFS
distance fields with greedy descent and hashed tie-breaking (no per-guest A*).
Guests/particles/floaters are pooled; a degradation governor drops DPR, then
particle cap, then the guest soft-cap if the rolling frame average exceeds 15ms.
One seeded mulberry32 PRNG drives everything; the seed rides in the save code.
