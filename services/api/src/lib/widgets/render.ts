/**
 * Server-side render templating for Tier A widgets. Because Tier A renders in a
 * sandbox="" iframe (no scripts), the widget UI cannot reflect its own Postgres
 * state on the client. This fills {{state.x}} / {{x}} placeholders in ui_html
 * from the widget's state.data, server-side, before the dashboard renders it in
 * the iframe.
 *
 * Security: every substituted value is HTML-escaped. state.data is mutated by
 * invokeWidget from LLM-supplied tool input, so escaping is the boundary that
 * stops a state value from injecting tags/attributes. The rendered output is
 * only ever fed to WidgetFrame's sandbox="" iframe, never the main DOM.
 */

/** HTML-escape a string for safe interpolation into element text or attributes. */
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&#39;";
    }
  });
}

/** Resolve a dotted path (with an optional leading `state.`) against state.data. */
function resolvePath(path: string, state: Record<string, unknown>): unknown {
  const data = (state?.data as Record<string, unknown> | undefined) ?? {};
  const segments = path.replace(/^state\./, "").split(".");
  let cur: unknown = data;
  for (const seg of segments) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/**
 * Replace {{ path }} placeholders in `uiHtml` with HTML-escaped values from
 * `state.data`. Only bare dotted identifiers are allowed inside the braces
 * (no expressions, no function calls), so no expression evaluator is needed.
 * Missing keys render as the empty string.
 */
export function renderWidgetHtml(uiHtml: string, state: Record<string, unknown>): string {
  return uiHtml.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, expr: string) => {
    const value = resolvePath(expr, state);
    if (value === null || value === undefined) return "";
    const str = typeof value === "string" ? value : JSON.stringify(value);
    return escapeHtml(str);
  });
}

export interface TierCPageOpts {
  /** Skip {{path}} interpolation entirely (manifest.raw_html). App-class
   *  widgets full of JS need this: the interpolator would otherwise destroy
   *  any {{word}}-shaped sequence in their source. Opt-in for back-compat
   *  with Tier C widgets that template via {{state.x}}. */
  raw?: boolean;
  /** Widget slug; enables the SandWidget state SDK when present. */
  slug?: string;
  /** Scoped state token from mintWidgetToken; null when auth is unconfigured. */
  token?: string | null;
  /** Studio preview: inject the console-capture harness and a SandWidget MOCK
   *  (save/load do not persist) instead of the real SDK. Served from the
   *  preview stash so the page gets the REAL Tier C CSP - the dashboard's own
   *  CSP (script-src 'self') is inherited by srcdoc frames and would silently
   *  block every inline script. */
  preview?: boolean;
}

/** Console/error capture + SandWidget mock for Studio previews. Forwards
 *  console output and page errors to the embedding dashboard via postMessage. */
const PREVIEW_HARNESS =
  "<script>(function(){" +
  "function send(kind,parts){try{parent.postMessage({__sw_studio:1,kind:kind," +
  "text:Array.prototype.map.call(parts,function(p){try{return typeof p===\"string\"?p:JSON.stringify(p)}catch(e){return String(p)}}).join(\" \")},\"*\")}catch(e){}}" +
  "[\"log\",\"info\",\"warn\",\"error\"].forEach(function(k){var orig=console[k];console[k]=function(){send(k,arguments);orig.apply(console,arguments)}});" +
  "window.addEventListener(\"error\",function(e){send(\"pageerror\",[e.message+\" (line \"+e.lineno+\")\"])});" +
  "window.addEventListener(\"unhandledrejection\",function(e){send(\"pageerror\",[\"unhandled rejection: \"+(e.reason&&e.reason.message||e.reason)])});" +
  "window.SandWidget={state:(window.__widget_state__||{})," +
  "load:function(){send(\"info\",[\"SandWidget.load() (preview: returns {})\"]);return Promise.resolve({})}," +
  "save:function(d){var n=0;try{n=JSON.stringify(d).length}catch(e){}" +
  "send(\"info\",[\"SandWidget.save() (preview: not persisted, \"+n+\" bytes)\"]);return Promise.resolve({ok:true,preview:true})}};" +
  "})();</script>";

const SLUG_SAFE = /^[a-z][a-z0-9-]{1,39}$/;

/** The in-page SDK: window.SandWidget.{state,load,save}. Persists the widget's
 *  own state.data via the public scoped-token endpoints, giving sandboxed
 *  (storage-less, null-origin) widget pages real persistence. */
function sdkScript(slug: string, token: string | null): string {
  if (!SLUG_SAFE.test(slug)) return "";
  const tokenJson = JSON.stringify(token);
  const baseJson = JSON.stringify(`/v1/widgets/c/${slug}/state`);
  return (
    "<script>window.SandWidget=(function(){" +
    `var T=${tokenJson},B=${baseJson};` +
    "function fail(){return Promise.reject(new Error(\"widget state API unavailable\"))}" +
    "return{state:(window.__widget_state__||{})," +
    "load:function(){if(!T)return fail();" +
    "return fetch(B,{headers:{\"X-Widget-Token\":T}}).then(function(r){" +
    "if(!r.ok)throw new Error(\"widget state load failed: \"+r.status);return r.json()})" +
    ".then(function(j){return j.data})}," +
    "save:function(data){if(!T)return fail();" +
    "return fetch(B,{method:\"PUT\",headers:{\"X-Widget-Token\":T,\"Content-Type\":\"application/json\"}," +
    "body:JSON.stringify({data:data})}).then(function(r){" +
    "if(!r.ok)throw new Error(\"widget state save failed: \"+r.status);return r.json()})}" +
    "};})();</script>"
  );
}

/**
 * Build the full HTML document for a Tier C (interactive) widget. Unlike Tier A
 * (sandbox="" srcDoc, no scripts), a Tier C widget's ui_html may contain inline
 * <script> and runs in a scripts-enabled, null-origin sandboxed iframe served
 * from /v1/widgets/c/<slug>. The widget's own data is injected as
 * window.__widget_state__ for its client JS, and (unless opts.raw) {{state.x}}
 * placeholders are interpolated server-side. The state JSON has `<` escaped so
 * a value can never break out of the <script> tag. When a slug is provided the
 * SandWidget persistence SDK is injected ahead of the widget's own markup.
 */
export function renderTierCPage(
  uiHtml: string,
  state: Record<string, unknown>,
  opts: TierCPageOpts = {}
): string {
  const data = (state?.data as Record<string, unknown> | undefined) ?? {};
  const stateJson = JSON.stringify(data).replace(/</g, "\\u003c");
  const interpolated = opts.raw === true ? uiHtml : renderWidgetHtml(uiHtml, state);
  const sdk = opts.preview === true ? PREVIEW_HARNESS : opts.slug ? sdkScript(opts.slug, opts.token ?? null) : "";
  const baseStyle =
    "<style>:root{color-scheme:dark}html,body{margin:0;padding:16px;background:#0f0f0f;color:#e4e4e7;" +
    "font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.5}" +
    "a{color:#4DD0E1}button{cursor:pointer}</style>";
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `${baseStyle}<script>window.__widget_state__=${stateJson};</script>${sdk}</head>` +
    `<body>${interpolated}</body></html>`
  );
}
