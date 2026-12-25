/**
 * Cross-device settings sync. Dashboard preferences live in a known set of
 * localStorage keys (theme/appearance, Sandy/voice, nav layout, agent
 * defaults …). This mirrors them to the server (/v1/preferences) so a change
 * on one device follows the user to every device and session.
 *
 * Flow:
 *  - pullPrefs()   at boot, BEFORE settings are read, writes the server blob
 *                  into localStorage so the app initializes from synced values.
 *  - initPrefsSync() patches localStorage so any change to a pref key
 *                  debounce-pushes the current blob back to the server.
 */
const TOKEN_KEY = "sandcastles_token";

// Keys we sync. The auth token and per-device drafts are deliberately excluded.
const PREF_KEYS = [
  "sc_settings", "sc_nav_groups",
  "sandy-provider", "sandy-theme", "sandy-circle-style", "sandy-visual-style",
  "sandy-visual-model", "sandy-voice-model", "sandy-debug-mode", "sandy-ready-chime",
  "sandy-show-history", "sandy-show-transcript", "sandy-wave-sound",
  "agentDefaults.v1", "agentRunDetail.stepDepth", "agentRunDetail.viewMode2",
  "sc.workflow.developerMode", "sc.workflow.paletteCollapsed",
  "wallet_alert_email",
];
const PREF_SET = new Set(PREF_KEYS);

function token(): string | null {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}

let suppressed = false; // true while pullPrefs writes, so we don't echo back

/** Fetch the server blob and apply it to localStorage. Fail-open (offline uses
 *  whatever is already local). Times out so a slow network can't hang boot. */
export async function pullPrefs(timeoutMs = 2500): Promise<void> {
  const t = token();
  if (!t) return;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch("/v1/preferences", { headers: { Authorization: `Bearer ${t}` }, signal: ctrl.signal });
    if (!res.ok) return;
    const data = (await res.json()) as { preferences?: Record<string, unknown> };
    const prefs = data.preferences ?? {};
    suppressed = true;
    for (const [k, v] of Object.entries(prefs)) {
      if (!PREF_SET.has(k)) continue;
      if (v == null) localStorage.removeItem(k);
      else localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v));
    }
  } catch {
    /* offline / slow / aborted - keep local values */
  } finally {
    suppressed = false;
    clearTimeout(timer);
  }
}

function collectPrefs(): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const k of PREF_KEYS) out[k] = localStorage.getItem(k); // null => cleared, server removes it
  return out;
}

let pushTimer: ReturnType<typeof setTimeout> | null = null;
export function pushPrefs(): void {
  const t = token();
  if (!t || suppressed) return;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    fetch("/v1/preferences", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${t}` },
      body: JSON.stringify({ preferences: collectPrefs() }),
    }).catch(() => { /* best-effort; the next change retries */ });
  }, 800);
}

let started = false;
/** Patch localStorage so pref changes auto-push; also react to cross-tab edits. */
export function initPrefsSync(): void {
  if (started) return;
  started = true;
  const origSet = localStorage.setItem.bind(localStorage);
  const origRemove = localStorage.removeItem.bind(localStorage);
  localStorage.setItem = (k: string, v: string) => { origSet(k, v); if (PREF_SET.has(k)) pushPrefs(); };
  localStorage.removeItem = (k: string) => { origRemove(k); if (PREF_SET.has(k)) pushPrefs(); };
  window.addEventListener("storage", (e) => { if (e.key && PREF_SET.has(e.key)) pushPrefs(); });
}
