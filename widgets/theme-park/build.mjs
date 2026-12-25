// Assemble dev.html from src/ chunks. dev.html's <head> mirrors the server's
// renderTierCPage wrapper byte-for-byte (plus a CSP meta that mirrors the real
// response header) so local playtests run under the same policy the widget
// ships under. Everything between <body> markers becomes ui_html at install.
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "src");

const HEAD =
  `<!doctype html><html><head><meta charset="utf-8">\n` +
  `<meta name="viewport" content="width=device-width,initial-scale=1">\n` +
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https: data:; font-src https: data:; connect-src https:">\n` +
  `<style>:root{color-scheme:dark}html,body{margin:0;padding:16px;background:#0f0f0f;color:#e4e4e7;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.5}a{color:#4DD0E1}button{cursor:pointer}</style>\n` +
  `<script>window.__widget_state__={};</script>\n` +
  `</head><body>\n`;

const markup = readFileSync(join(src, "markup.html"), "utf8");
const jsFiles = readdirSync(src).filter((f) => f.endsWith(".js")).sort();
const js = jsFiles.map((f) => `// ==== ${f} ====\n` + readFileSync(join(src, f), "utf8")).join("\n");

const body = markup + "\n<script>\n" + js + "\n</script>\n";

// Tripwire: the server-side interpolator would silently destroy any
// double-curly placeholder-looking sequence in ui_html.
const hit = body.match(/\{\{\s*[\w.]+\s*\}\}/);
if (hit) {
  console.error(`FATAL: interpolation-pattern sequence found in output: ${JSON.stringify(hit[0])}`);
  process.exit(1);
}

writeFileSync(join(here, "dev.html"), HEAD + body + "</body></html>\n");
console.log(`dev.html assembled: ${((HEAD + body).length / 1024).toFixed(1)} KB total, ${jsFiles.length} js chunks: ${jsFiles.join(", ")}`);
