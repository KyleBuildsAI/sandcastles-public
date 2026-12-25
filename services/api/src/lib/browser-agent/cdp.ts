import {isSandyComputer} from "./sandy-policy.js";
/**
 * Browser agent runtime: a headless Chromium per session, driven over the
 * Chrome DevTools Protocol.
 *
 * The API container has no browser, so each session launches a sibling
 * container from the Playwright image already on the box (same pattern as the
 * code-execute sandbox), attached to the API's own Docker network. Control is
 * raw CDP over WebSocket - the `ws` package is already a dependency, so this
 * adds zero new packages. Containers are labeled for cleanup and stopped when
 * the session is deleted.
 */
import WebSocket from "ws";
import docker from "../docker.js";
import { query } from "../db.js";

const BROWSER_IMAGE = process.env.BROWSER_IMAGE ?? "mcr.microsoft.com/playwright:v1.58.2-noble";
const CHROMIUM_PATH = process.env.BROWSER_CHROMIUM_PATH ?? "/ms-playwright/chromium-1208/chrome-linux64/chrome";
const LABEL = "sandcastles.browser-session";
// Sandy's operator session keeps one persistent Chromium profile on a Docker
// volume, so sites the owner signs into through the live view stay signed in
// after the idle reaper removes the container.
export const OPERATOR_TITLE = "Sandy operator";
const OPERATOR_PROFILE_VOLUME = process.env.BROWSER_OPERATOR_PROFILE_VOLUME ?? "sandy-operator-profile";
async function isOperatorSession(sessionId: string): Promise<boolean> {
  const r = await query<{ title: string }>("SELECT title FROM browser_sessions WHERE id = $1", [sessionId])
    .catch(() => ({ rows: [] as { title: string }[] }));
  return r.rows[0]?.title === OPERATOR_TITLE;
}

function containerName(sessionId: string): string {
  return `sc-browser-${sessionId.slice(0, 8)}`;
}

async function apiNetworkName(): Promise<string> {
  const info = await docker.getContainer(process.env.HOSTNAME ?? "").inspect();
  const nets = Object.keys(info.NetworkSettings?.Networks ?? {});
  if (nets.length === 0) throw new Error("could not determine the API container's network");
  return nets[0];
}

async function containerIp(name: string, network: string): Promise<string> {
  const info = await docker.getContainer(name).inspect();
  const ip = info.NetworkSettings?.Networks?.[network]?.IPAddress;
  if (!ip) throw new Error(`no IP for ${name} on ${network}`);
  return ip;
}

/** Start (or reuse) the session's Chromium container; returns its CDP base URL. */
export async function ensureBrowser(sessionId: string, options: {sandy?:boolean} = {}): Promise<string> {
  if(await isSandyComputer(sessionId)){
    if(!options.sandy)throw new Error("This workspace is managed from Sandy's Computer page. Public reading permissions apply.");
    return (await import("./isolated.js")).ensureIsolatedBrowser(sessionId);
  }
  if(options.sandy)throw new Error("Unknown Sandy workspace");
  const name = containerName(sessionId);
  const network = await apiNetworkName();

  try {
    const existing = docker.getContainer(name);
    const info = await existing.inspect();
    if (info.State.Running) return `http://${await containerIp(name, network)}:9223`;
    await existing.remove({ force: true });
  } catch { /* not found - create below */ }

  // Modern Chrome binds its DevTools socket to 127.0.0.1 no matter what
  // --remote-debugging-address says, so a node TCP forwarder (the Playwright
  // image ships node) exposes it to the Docker network on :9223.
  const forwarder =
    "const net=require(\"net\");net.createServer(c=>{const u=net.connect(9222,\"127.0.0.1\");c.pipe(u).pipe(c);c.on(\"error\",()=>u.destroy());u.on(\"error\",()=>c.destroy())}).listen(9223,\"0.0.0.0\")";
  const operator = await isOperatorSession(sessionId);
  // Headless Chrome reports itself as "HeadlessChrome", which many shops turn
  // away outright; report the same Chrome major version as a desktop build.
  const cmd =
    (operator ? "rm -f /profile/Singleton*; " : "") +
    `M=$(${CHROMIUM_PATH} --version | grep -oE '[0-9]+' | head -1); ` +
    `${CHROMIUM_PATH} --headless --no-sandbox --disable-gpu --disable-dev-shm-usage ` +
    `--remote-debugging-port=9222 --window-size=1280,900 --user-data-dir=${operator ? "/profile" : "/tmp/sc-profile"} ` +
    `--user-agent="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/$M.0.0.0 Safari/537.36" about:blank & ` +
    `exec node -e '${forwarder}'`;

  const container = await docker.createContainer({
    name,
    Image: BROWSER_IMAGE,
    Labels: { [LABEL]: sessionId },
    Cmd: ["/bin/sh", "-c", cmd],
    HostConfig: {
      NetworkMode: network,
      Memory: 1024 * 1024 * 1024,
      AutoRemove: false,
      ...(operator ? { Binds: [`${OPERATOR_PROFILE_VOLUME}:/profile`] } : {}),
    },
  });
  await container.start();

  const base = `http://${await containerIp(name, network)}:9223`;
  // Wait for CDP to come up.
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return base;
    } catch { /* not ready yet */ }
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error("Chromium container did not become ready");
}

// Removing a container kills Chrome before it writes recent cookies and site
// data, so the operator's browser is asked to quit first to keep sign-ins.
async function closeChromeGracefully(name: string): Promise<void> {
  try {
    const base = `http://${await containerIp(name, await apiNetworkName())}:9223`;
    const { webSocketDebuggerUrl } = await (await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(3000) })).json() as { webSocketDebuggerUrl: string };
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(webSocketDebuggerUrl);
      const done = () => { clearTimeout(timer); ws.terminate(); resolve(); };
      const timer = setTimeout(done, 3000);
      ws.on("open", () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" })));
      ws.on("close", done);
      ws.on("error", done);
    });
    await new Promise((res) => setTimeout(res, 1500));
  } catch { /* not running */ }
}

export async function stopBrowser(sessionId: string): Promise<void> {
  if(await isSandyComputer(sessionId))return (await import("./isolated.js")).stopIsolatedBrowser(sessionId);
  if (await isOperatorSession(sessionId)) await closeChromeGracefully(containerName(sessionId));
  try { await docker.getContainer(containerName(sessionId)).remove({ force: true }); } catch { /* gone */ }
}

/**
 * Reap browser containers that are no longer worth keeping warm: their
 * session row is gone (orphaned), or the session has been idle past
 * BROWSER_IDLE_MINUTES. The live gateway bumps updated_at on attach and on a
 * heartbeat, so an open live view is never idle-reaped. Each container holds
 * ~1 GiB, so this keeps abandoned sessions from accumulating.
 */
export async function reapIdleBrowserContainers(activeSessionIds: () => Set<string>): Promise<void> {
  const idleMinutes = Number(process.env.BROWSER_IDLE_MINUTES ?? "60") || 60;
  let containers: Array<{ Names: string[]; Labels: Record<string, string> }>;
  try {
    containers = await docker.listContainers({ all: false, filters: { label: [LABEL] } }) as never;
  } catch { return; }

  const live = activeSessionIds();
  const rows = (await query<{ id: string }>(
    `SELECT id FROM browser_sessions WHERE updated_at > NOW() - ($1 || ' minutes')::interval`,
    [String(idleMinutes)],
  ).catch(() => ({ rows: [] as { id: string }[] }))).rows;
  const keep = new Set(rows.map((r) => r.id.slice(0, 8)));
  for (const id of live) keep.add(id.slice(0, 8));

  for (const container of containers) {
    const sessionId = container.Labels?.[LABEL];
    if (!sessionId) continue;
    if (keep.has(sessionId.slice(0, 8))) continue;
    const name = container.Names[0].replace(/^\//, "");
    if (await isOperatorSession(sessionId)) await closeChromeGracefully(name);
    try { await docker.getContainer(name).remove({ force: true }); } catch { /* raced */ }
  }
}

/** Minimal flat-session CDP client. One page target per session. */
export class Cdp {
  private ws!: WebSocket;
  private msgId = 0;
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private sessionId = "";
  private eventHandlers: Array<(method: string, params: Record<string, unknown>) => void> = [];
  private closeHandlers: Array<() => void> = [];

  /** Subscribe to CDP events (screencast frames, navigations, ...). */
  onEvent(handler: (method: string, params: Record<string, unknown>) => void): void {
    this.eventHandlers.push(handler);
  }

  /** Subscribe to transport close (browser container gone, socket dropped). */
  onClose(handler: () => void): void {
    this.closeHandlers.push(handler);
  }

  static async connect(baseUrl: string): Promise<Cdp> {
    const version = (await (await fetch(`${baseUrl}/json/version`)).json()) as { webSocketDebuggerUrl: string };
    const cdp = new Cdp();
    await cdp.open(version.webSocketDebuggerUrl);
    // Reuse an existing tab, preferring one that shows a real page over a blank one and skipping a tab that
    // doesn't answer. Sandy's browser had gathered a blank tab first and an unresponsive one (2026-10-29), so the
    // live view showed white or timed out. Create a tab only when none answers.
    const targets = (await cdp.send("Target.getTargets")) as { targetInfos: Array<{ targetId: string; type: string; url?: string }> };
    const pages = targets.targetInfos.filter((t) => t.type === "page");
    const blank = (t: { url?: string }) => !t.url || t.url.startsWith("about:");
    for (const target of [...pages.filter((t) => !blank(t)), ...pages.filter(blank)]) {
      try {
        const attach = (await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true })) as { sessionId: string };
        cdp.sessionId = attach.sessionId;
        await Promise.race([cdp.page("Page.enable"), new Promise((_, reject) => setTimeout(() => reject(new Error("tab did not answer")), 5000))]);
        await cdp.page("Runtime.enable");
        // A background tab never paints, so the live view would get no frames; this one becomes the visible tab.
        await cdp.page("Page.bringToFront").catch(() => { /* older browsers: the view may stay blank */ });
        return cdp;
      } catch { /* try the next tab */ }
    }
    const targetId = ((await cdp.send("Target.createTarget", { url: "about:blank" })) as { targetId: string }).targetId;
    const attach = (await cdp.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
    cdp.sessionId = attach.sessionId;
    await cdp.page("Page.enable");
    await cdp.page("Runtime.enable");
    return cdp;
  }

  private open(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(url, { perMessageDeflate: false });
      this.ws.on("open", () => resolve());
      this.ws.on("error", (e) => reject(e instanceof Error ? e : new Error(String(e))));
      this.ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(String(raw)) as {
            id?: number; result?: Record<string, unknown>; error?: { message: string };
            method?: string; params?: Record<string, unknown>;
          };
          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message));
            else p.resolve(msg.result ?? {});
          } else if (msg.method) {
            for (const handler of this.eventHandlers) {
              try { handler(msg.method, msg.params ?? {}); } catch { /* handler errors stay local */ }
            }
          }
        } catch { /* malformed frame */ }
      });
      this.ws.on("close", () => {
        for (const pending of this.pending.values()) pending.reject(new Error("Browser connection closed"));
        this.pending.clear();
        for (const handler of this.closeHandlers) {
          try { handler(); } catch { /* handler errors stay local */ }
        }
      });
    });
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = ++this.msgId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP ${method} timed out`)); }
      }, 30_000);
    });
  }

  /** Page-session-scoped command. */
  page(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.send(method, params, this.sessionId);
  }

  async evaluate<T>(expression: string): Promise<T> {
    const r = (await this.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as
      { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "evaluate failed");
    }
    return r.result?.value as T;
  }

  async navigate(url: string): Promise<void> {
    await this.page("Page.navigate", { url });
    for (let i = 0; i < 30; i++) {
      const state = await this.evaluate<string>("document.readyState").catch(() => "loading");
      if (state === "complete" || state === "interactive") break;
      await new Promise((res) => setTimeout(res, 500));
    }
    await new Promise((res) => setTimeout(res, 800)); // JS settle
  }

  async screenshotJpeg(): Promise<Buffer> {
    const r = (await this.page("Page.captureScreenshot", { format: "jpeg", quality: 55 })) as { data: string };
    return Buffer.from(r.data, "base64");
  }

  close(): void {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}
