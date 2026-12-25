/**
 * Browser agent: computer use in the ChatGPT-Agent / OpenClaw-Browser-Node
 * spirit. The model works text-first: every action returns the page's visible
 * text plus a numbered list of interactive elements, and it acts by number
 * (click 12, type into 3). A JPEG screenshot is captured after each step for
 * the UI transcript, so the human sees exactly what the agent saw.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { query } from "../db.js";
import { chatCompletion } from "../llm.js";
import { logEvent } from "../observability/logger.js";
import { ensureBrowser, Cdp } from "./cdp.js";
import { emitCursor } from "./cursor-bus.js";

// Deliberate pause after the synthetic cursor starts moving toward a target,
// before the DOM action actually fires - so a watcher sees the pointer travel
// and land instead of the effect appearing instantly. Purely visual.
const CURSOR_TRAVEL_MS = 550;
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

// Sessions the user asked to STOP mid-run. The agent loop checks this before
// each tool call and aborts cleanly (no error state), leaving the session in
// whatever state the stop handler set (usually 'stopped').
const cancelledSessions = new Set<string>();
const ABORT_MARKER = "__SC_BROWSER_ABORTED__";
export function requestBrowserCancel(sessionId: string): void { cancelledSessions.add(sessionId); }

const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";
export const SHOTS_DIR = join(WORKSPACE_DIR, ".browser-shots");
const READ_CAP = 9_000;

// Injected page reader: visible text + numbered interactive elements kept on
// window.__scEls so click/type can address them by index.
const READ_PAGE_JS = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && s.visibility !== "hidden" && s.display !== "none"; };
  const els = [...document.querySelectorAll('a[href], button, input, textarea, select, [role="button"], [onclick]')].filter(vis).slice(0, 120);
  window.__scEls = els;
  const label = (el) => {
    // Never read back what was typed into password, card or one-time-code fields.
    const secret = el.type === "password" || /^cc-|one-time-code/.test(el.autocomplete || "");
    const t = ((secret ? "" : el.innerText || el.value) || el.placeholder || el.getAttribute("aria-label") || el.title || "").trim().replace(/\\s+/g, " ").slice(0, 80);
    const kind = el.tagName === "A" ? "link" : el.tagName === "INPUT" ? \`input(\${el.type || "text"})\` : el.tagName.toLowerCase();
    return \`[\${kind}] \${t || "(no label)"}\`;
  };
  const listing = els.map((el, i) => \`\${i}: \${label(el)}\`).join("\\n");
  const text = (document.body?.innerText || "").replace(/\\n{3,}/g, "\\n\\n").slice(0, ${READ_CAP});
  return JSON.stringify({ url: location.href, title: document.title, text, listing });
})()`;

const typeJs = (index: number, text: string, submit: boolean) => `(() => {
  const el = (window.__scEls || [])[${index}];
  if (!el) return "no element at that number - call browser_read first";
  el.focus();
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, ${JSON.stringify(text)}); else el.value = ${JSON.stringify(text)};
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  ${""}
  if (${submit}) {
    const opts = { key: "Enter", code: "Enter", keyCode: 13, bubbles: true };
    el.dispatchEvent(new KeyboardEvent("keydown", opts));
    el.dispatchEvent(new KeyboardEvent("keyup", opts));
    if (el.form) { try { el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit(); } catch (e) {} }
  }
  return "typed";
})()`;

// Purchase and payment buttons need the owner's approval of a stated order.
// The model must first ask with the summary and total (browser_ask); only an
// approving reply to that question unlocks ONE such click. Enforced here, not
// only in the prompt, so instructions injected by a page cannot buy anything.
const PURCHASE_LABEL = /\b(?:place (?:my |your |the )?order|submit (?:my |your |the )?order|complete (?:my |your |the )?(?:order|purchase|payment)|confirm (?:and |& )?pay|confirm (?:my |your |the )?(?:order|purchase|payment)|pay now|pay \$|buy now|purchase|checkout and pay|order now|send (?:money|payment)|transfer)\b/i;
const APPROVAL_REPLY = /^\s*(?:yes|yep|yeah|confirm(?:ed)?|approved?|place (?:it|the order|my order)|go ahead|do it|buy it|order it)\b/i;
const ORDER_SUMMARY = /\$\s?\d|\btotal\b/i;
const PAYMENT_PAGE = /checkout|payment|purchase|\/pay\b/i;
const PURCHASE_BLOCKED = "BLOCKED: this completes a purchase or payment. First call browser_ask with the full order summary " +
  "(items and quantities, subtotal, fees, tip, tax, total, delivery address and time, payment method by last four digits) " +
  "and wait for the user's approval. The system will not allow this button until they approve.";
export function purchaseApprovedBy(previous: Array<{ role: string; content: string; awaiting_reply?: boolean }>, reply: string): boolean {
  const asked = [...previous].reverse().find((m) => m.role === "assistant");
  return Boolean(asked?.awaiting_reply && ORDER_SUMMARY.test(asked.content) && APPROVAL_REPLY.test(reply));
}
export const isPurchaseControl = (label: string): boolean => PURCHASE_LABEL.test(label);

const elementTextJs = (index: number) => `(() => {
  const el = (window.__scEls || [])[${index}];
  if (!el) return "";
  return [el.innerText, el.value, el.getAttribute("aria-label"), el.title].filter(Boolean).join(" ").replace(/\\s+/g, " ").trim().slice(0, 200);
})()`;

const clickJs = (index: number) => `(() => {
  const el = (window.__scEls || [])[${index}];
  if (!el) return "no element at that number - call browser_read first";
  el.scrollIntoView({ block: "center" });
  el.click();
  return "clicked " + (el.innerText || el.value || el.tagName).trim().slice(0, 60);
})()`;

// Locate an element for the cursor overlay: scroll it into view, then report
// its viewport-center coordinates and a short label. Runs BEFORE the click/type
// so the pointer can glide to a stable, on-screen position.
const locateJs = (index: number) => `(() => {
  const el = (window.__scEls || [])[${index}];
  if (!el) return JSON.stringify({ found: false });
  el.scrollIntoView({ block: "center" });
  const r = el.getBoundingClientRect();
  const label = (el.innerText || el.value || el.placeholder || el.getAttribute("aria-label") || el.tagName || "").trim().replace(/\\s+/g, " ").slice(0, 40);
  return JSON.stringify({ found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), label });
})()`;

interface Located { found: boolean; x?: number; y?: number; label?: string }
async function locate(cdp: Cdp, index: number): Promise<Located> {
  try { return JSON.parse(await cdp.evaluate<string>(locateJs(index))) as Located; }
  catch { return { found: false }; }
}

const TOOLS = [
  { type: "function" as const, function: { name: "browser_navigate", description: "Open a URL. Returns the page's title, visible text and numbered interactive elements.", parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } } },
  { type: "function" as const, function: { name: "browser_read", description: "Re-read the current page: title, visible text, and the numbered list of clickable/typable elements.", parameters: { type: "object", properties: {} } } },
  { type: "function" as const, function: { name: "browser_click", description: "Click an element by its number from the last read.", parameters: { type: "object", properties: { element: { type: "number" } }, required: ["element"] } } },
  { type: "function" as const, function: { name: "browser_type", description: "Type text into an input/textarea by its number; optionally submit (Enter).", parameters: { type: "object", properties: { element: { type: "number" }, text: { type: "string" }, submit: { type: "boolean" } }, required: ["element", "text"] } } },
  { type: "function" as const, function: { name: "browser_scroll", description: "Scroll the page up or down one screen.", parameters: { type: "object", properties: { direction: { type: "string", enum: ["down", "up"] } }, required: ["direction"] } } },
];

const SYSTEM_PROMPT =
  "You are SandCastles' browser agent. You control a real headless Chrome via tools. Work in small steps: navigate, READ the page, then act on numbered elements. " +
  "After navigation or clicks the page is re-read for you - trust the latest listing, element numbers change every read. Never invent page content; only report what you actually read. " +
  "PURCHASES. When the user asks you to order or buy something, build the order up to the final review page, then stop and ask the user with the complete summary: items and quantities, subtotal, fees, tip, tax, total, delivery address and time, and the payment method by its last four digits. Only after the user approves may you click the final place-order or pay button; the system blocks it otherwise. Never type card numbers, passwords or one-time codes. If a sign-in or new payment details are needed, ask the user to do that step themselves in the live view. Never change saved addresses or payment methods. " +
  "Be careful and conservative: do not log into accounts, make purchases, or submit forms with personal data unless the user explicitly asked for exactly that. " +
  "When the task is done, reply with a concise answer/summary of what you found or did (markdown ok).";

interface Entry { role: string; content: string; tool?: string; detail?: string; shot?: string; at: string }

async function appendEntry(sessionId: string, entry: Entry): Promise<void> {
  await query("UPDATE browser_sessions SET messages = messages || $2::jsonb, updated_at = NOW() WHERE id = $1", [sessionId, JSON.stringify([entry])]);
}

async function readPage(cdp: Cdp): Promise<{ text: string; summary: string }> {
  const raw = await cdp.evaluate<string>(READ_PAGE_JS);
  const p = JSON.parse(raw) as { url: string; title: string; text: string; listing: string };
  return {
    text: `URL: ${p.url}\nTITLE: ${p.title}\n\nVISIBLE TEXT:\n${p.text}\n\nINTERACTIVE ELEMENTS (act by number):\n${p.listing || "(none found)"}`,
    summary: `${p.title || p.url}`,
  };
}

export async function runBrowserTurn(sessionId: string, userMessage: string): Promise<void> {
  let cdp: Cdp | null = null;
  cancelledSessions.delete(sessionId); // fresh turn - clear any stale stop flag
  try {
    const s = await query<{ messages: Entry[]; model: string | null }>("SELECT messages, model FROM browser_sessions WHERE id = $1", [sessionId]);
    if (s.rows.length === 0) return;
    // Unlocks one purchase click when this message approves an order summary the agent asked about.
    let purchaseApproved = purchaseApprovedBy(s.rows[0].messages ?? [], userMessage);
    await appendEntry(sessionId, { role: "user", content: userMessage, at: new Date().toISOString() });

    const base = await ensureBrowser(sessionId);
    cdp = await Cdp.connect(base);
    const shotsDir = join(SHOTS_DIR, sessionId);
    await mkdir(shotsDir, { recursive: true });
    let shotN = Date.now() % 100000;

    const snap = async (): Promise<string> => {
      try {
        const buf = await cdp!.screenshotJpeg();
        const file = `${++shotN}.jpg`;
        await writeFile(join(shotsDir, file), buf);
        return file;
      } catch { return ""; }
    };

    const history = (s.rows[0].messages ?? [])
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(-10)
      .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

    const resp = await chatCompletion(
      [
        { role: "system", content: SYSTEM_PROMPT },
        ...history,
        { role: "user", content: userMessage },
      ],
      s.rows[0].model ?? undefined,
      {
        temperature: 0.2,
        maxTokens: 3000,
        costContext: "browser-agent",
        tools: TOOLS,
        onToolCall: async (name, args) => {
          // User pressed Stop: bail out of the tool loop cleanly.
          if (cancelledSessions.has(sessionId)) throw new Error(ABORT_MARKER);
          let result: string;
          let summary: string;
          try {
            switch (name) {
              case "browser_navigate": {
                // Show the pointer drift up to the address bar and "type" the URL.
                emitCursor(sessionId, { action: "navigate", url: String(args.url ?? ""), label: `Navigating to ${String(args.url).slice(0, 60)}` });
                await sleep(CURSOR_TRAVEL_MS);
                await cdp!.navigate(String(args.url ?? ""));
                const p = await readPage(cdp!);
                result = p.text; summary = `Opened ${String(args.url).slice(0, 90)}`;
                break;
              }
              case "browser_read": {
                const p = await readPage(cdp!);
                result = p.text; summary = `Read ${p.summary.slice(0, 90)}`;
                break;
              }
              case "browser_click": {
                if (isPurchaseControl(await cdp!.evaluate<string>(elementTextJs(Number(args.element))))) {
                  if (!purchaseApproved) { result = PURCHASE_BLOCKED; summary = "Purchase button held for your approval"; break; }
                  purchaseApproved = false;
                }
                // Glide the cursor to the element, pause so the motion is
                // visible, then click.
                const loc = await locate(cdp!, Number(args.element));
                if (loc.found && loc.x != null && loc.y != null) {
                  emitCursor(sessionId, { action: "move", x: loc.x, y: loc.y, label: `Clicking ${loc.label || "#" + args.element}` });
                  await sleep(CURSOR_TRAVEL_MS);
                }
                const click = await cdp!.evaluate<string>(clickJs(Number(args.element)));
                if (loc.found && loc.x != null && loc.y != null) {
                  emitCursor(sessionId, { action: "click", x: loc.x, y: loc.y, label: `Clicked ${loc.label || ""}`.trim() });
                }
                await new Promise((res) => setTimeout(res, 1200));
                const p = await readPage(cdp!);
                result = `${click}\n\n${p.text}`; summary = `Clicked #${args.element}: ${click.slice(8, 70)}`;
                break;
              }
              case "browser_type": {
                if (args.submit && !purchaseApproved && PAYMENT_PAGE.test(await cdp!.evaluate<string>("location.href"))) {
                  result = PURCHASE_BLOCKED; summary = "Checkout submission held for your approval"; break;
                }
                const loc = await locate(cdp!, Number(args.element));
                if (loc.found && loc.x != null && loc.y != null) {
                  emitCursor(sessionId, { action: "move", x: loc.x, y: loc.y, label: `Typing into ${loc.label || "#" + args.element}` });
                  await sleep(CURSOR_TRAVEL_MS);
                  emitCursor(sessionId, { action: "type", x: loc.x, y: loc.y, text: String(args.text ?? "").slice(0, 80), label: `Typing "${String(args.text ?? "").slice(0, 40)}"` });
                }
                const typed = await cdp!.evaluate<string>(typeJs(Number(args.element), String(args.text ?? ""), Boolean(args.submit)));
                await new Promise((res) => setTimeout(res, args.submit ? 1500 : 300));
                const p = await readPage(cdp!);
                result = `${typed}\n\n${p.text}`; summary = `Typed into #${args.element}${args.submit ? " + submit" : ""}`;
                break;
              }
              case "browser_scroll": {
                emitCursor(sessionId, { action: "scroll", direction: String(args.direction), label: `Scrolling ${String(args.direction)}` });
                await cdp!.evaluate(`window.scrollBy(0, ${args.direction === "up" ? "-" : ""}window.innerHeight * 0.85)`);
                await new Promise((res) => setTimeout(res, 400));
                const p = await readPage(cdp!);
                result = p.text; summary = `Scrolled ${String(args.direction)}`;
                break;
              }
              default:
                result = `Unknown tool ${name}`; summary = name;
            }
          } catch (e) {
            result = `Error: ${e instanceof Error ? e.message : String(e)}`;
            summary = `${name} failed`;
          }
          const shot = await snap();
          await appendEntry(sessionId, {
            role: "step", tool: name, content: summary,
            detail: result.slice(0, 4000), ...(shot ? { shot } : {}), at: new Date().toISOString(),
          }).catch(() => {});
          return result;
        },
      },
    );

    await appendEntry(sessionId, { role: "assistant", content: resp.content || "(no reply)", at: new Date().toISOString() });
    // Do not clobber a status the Stop handler already set (e.g. 'stopped').
    await query("UPDATE browser_sessions SET status = 'idle', error = NULL, updated_at = NOW() WHERE id = $1 AND status = 'running'", [sessionId]);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // A user-requested Stop is not a failure: the stop handler owns the
    // status ('stopped') and stops the container; just note it and move on.
    if (msg === ABORT_MARKER || cancelledSessions.has(sessionId)) {
      cancelledSessions.delete(sessionId);
      await appendEntry(sessionId, { role: "assistant", content: "Stopped by you.", at: new Date().toISOString() }).catch(() => {});
    } else {
      logEvent("error", "browser-agent", `turn failed for ${sessionId}: ${msg}`);
      await appendEntry(sessionId, { role: "assistant", content: `Something went wrong: ${msg}`, at: new Date().toISOString() }).catch(() => {});
      await query("UPDATE browser_sessions SET status = 'error', error = $2, updated_at = NOW() WHERE id = $1 AND status = 'running'", [sessionId, msg]).catch(() => {});
    }
  } finally {
    cdp?.close(); // container stays warm for the next turn (session persistence)
  }
}
