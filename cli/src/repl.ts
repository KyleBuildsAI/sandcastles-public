import { createInterface, type Interface } from "node:readline";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { Command } from "commander";
import { printBanner } from "./banner.js";
import { c } from "./colors.js";
import { SandcastlesClient, loadToken, saveToken } from "./client.js";
import { thinking, tooling } from "./spinner.js";
import { rule, userTurn, assistantTurn, errorTurn, openInputFrame, closeInputFrame, isInInputFrame, drawBottomRuleBelow } from "./layout.js";
import { loadMode, getMode, setMode, renderModeBadge, renderModeLabel } from "./mode.js";

// Tiny pool of past-tense completion verbs. Keep short; full past-tense
// mapping lives with the verb bank (see docs/VERB_BANK.md).
const DONE_VERBS = ["Sandcastled", "Sculpted", "Summited", "Surfed", "Strategized", "Synthesized"];
function pickPastTenseVerb(): string {
  return DONE_VERBS[Math.floor(Math.random() * DONE_VERBS.length)];
}

const HISTORY_DIR = join(homedir(), ".sandcastles");
const HISTORY_PATH = join(HISTORY_DIR, "history");
const MAX_HISTORY = 500;

interface ReplState {
  activeAssistant?: string;
  activeProject?: string;
  privacyOn?: boolean;
}

function loadHistory(): string[] {
  try {
    if (existsSync(HISTORY_PATH)) {
      return readFileSync(HISTORY_PATH, "utf-8").split("\n").filter(Boolean).slice(-MAX_HISTORY);
    }
  } catch { /* ignore */ }
  return [];
}

function saveHistory(history: string[]): void {
  try {
    mkdirSync(HISTORY_DIR, { recursive: true });
    writeFileSync(HISTORY_PATH, history.slice(-MAX_HISTORY).join("\n") + "\n", "utf-8");
  } catch { /* ignore */ }
}

// Shell-style tokenizer: splits on whitespace, respects 'single' and "double" quotes,
// supports backslash escapes. Known limitation: nested escaped quotes within quoted
// strings (e.g., "he said \"hello\"") may not parse correctly - the backslash is consumed
// but the quote terminates the string. For complex arguments, use single quotes.
// No shell substitution, no globbing, no $vars.
function tokenize(input: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (const ch of input) {
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (current.length > 0) { out.push(current); current = ""; }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) out.push(current);
  return out;
}

// Sand-colored chevron ❯ (U+276F) as the prompt indicator.
const SAND_PROMPT = "\x1b[38;2;212;165;116m\u276F\x1b[0m";

// Emerald padlock + bracketed label for Private mode. The bracketed
// text stays readable in TTYs that don't render the emoji glyph; the
// emoji is the unmissable visual cue when it does render.
const PRIVATE_BADGE = "\x1b[38;2;110;231;183m🔒 [private]\x1b[0m";

function buildPrompt(state: ReplState): string {
  const parts: string[] = [renderModeBadge(getMode())];
  if (state.privacyOn) parts.push(PRIVATE_BADGE);
  parts.push(SAND_PROMPT);
  if (state.activeAssistant) parts.push(c.dim("@" + state.activeAssistant));
  if (state.activeProject) parts.push(c.dim("#" + state.activeProject));
  return parts.join(" ") + "  ";
}

const REPL_HELP = [
  "",
  c.bold("Just type naturally") + " - free text is sent as a chat message.",
  "",
  c.bold("REPL commands"),
  `  ${c.cyan("help")}                 Show this message`,
  `  ${c.cyan("clear")}                Clear the screen`,
  `  ${c.cyan("use @<slug>")}          Set the active assistant`,
  `  ${c.cyan("use #<slug>")}          Set the active project`,
  `  ${c.cyan("use --reset")}          Clear assistant and project context`,
  `  ${c.cyan("/plan")}                Switch to plan mode (read-only, no execution)`,
  `  ${c.cyan("/act")}                 Switch to act mode (full execution permitted)`,
  `  ${c.cyan("/mode")}                Show current mode`,
  `  ${c.cyan("/private")}             Toggle Private mode (route to local workstation only)`,
  `  ${c.cyan("/standard")}            Force Privacy off (allow cloud routing)`,
  `  ${c.cyan("exit")} or ${c.cyan("quit")}        Leave the REPL`,
  "",
  c.bold("CLI commands") + " (prefix with " + c.cyan("/") + " or use the command name directly):",
  `  ${c.dim("status")}  ${c.dim("assistants")}  ${c.dim("skills")}  ${c.dim("schedule list")}  ${c.dim("task submit \"...\"" )}`,
  "",
].join("\n");

// Top-level CLI command names. Input whose first token matches one of these
// is dispatched to commander. Everything else is sent as a chat message.
const KNOWN_COMMANDS = new Set([
  "login", "logout", "status", "configure", "health",
  "chat", "ask", "task", "assistants", "skills", "tools", "exec",
  "schedule", "mcp", "memory", "projects", "cost", "metrics",
  "models", "routing", "integrations", "report", "experiments",
  "autoskill", "pin", "approvals", "logs", "facts", "workstation",
]);

export async function startRepl(program: Command): Promise<void> {
  // Hydrate persisted Plan/Act mode (default plan on first run).
  loadMode();

  const client = new SandcastlesClient(
    (program.opts() as { apiUrl?: string }).apiUrl
  );

  // Check if the existing token is still valid; if not, try to re-authenticate
  let authenticated = false;
  const existingToken = loadToken();
  if (existingToken) {
    try {
      await tooling(async () => {
        await client.verifyToken();
      }, { finalMessage: "Verified" });
      authenticated = true;
    } catch {
      // Token expired or invalid - try silent re-login with the stored PIN
      // (the user had to have logged in at least once before for a token to exist)
      authenticated = false;
    }
  }

  // The server may not enforce PIN auth at all (auth disabled via the toggle).
  // In that case never prompt - the terminal inherits the dashboard session and
  // the CLI talks to the local API freely, so a "Session expired / enter PIN"
  // prompt would be wrong (this was the recurring bug).
  if (!authenticated) {
    try {
      const status = await client.authStatus();
      if (!status.authRequired) authenticated = true;
    } catch {
      // Status unreachable - fall through to the PIN prompt as a safe default.
    }
  }

  // If auth IS required and we still aren't authenticated, prompt for PIN once.
  if (!authenticated) {
    const rlPin = createInterface({ input: process.stdin, output: process.stderr });
    const pin = await new Promise<string>((resolve) => {
      rlPin.question(c.yellow("Session expired. ") + "Enter PIN to re-authenticate: ", (answer) => {
        rlPin.close();
        resolve(answer.trim());
      });
    });
    if (pin) {
      try {
        const result = await tooling(async () => {
          return await client.login(pin);
        }, { finalMessage: "Authenticated" });
        saveToken(result.token);
        authenticated = true;
      } catch (err) {
        console.error(c.red(`Login failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    }
  }

  const state: ReplState = {};
  printBanner({ authenticated, privacyOn: state.privacyOn });

  const history = loadHistory();
  let conversationId: string | undefined;

  const rl: Interface = createInterface({
    input: process.stdin,
    output: process.stdout,
    history,
    historySize: MAX_HISTORY,
    removeHistoryDuplicates: true,
    prompt: buildPrompt(state),
  });

  // Monkey-patch readline to redraw our bottom rule after every render.
  // Node readline calls clearScreenDown() inside _refreshLine, which wipes
  // anything below the input. We re-apply our rule immediately after.
  const rlAny = rl as unknown as Record<string, unknown>;
  if (typeof rlAny._refreshLine === "function" && process.stdout.isTTY) {
    const origRefreshLine = (rlAny._refreshLine as () => void).bind(rl);
    rlAny._refreshLine = function () {
      origRefreshLine();
      if (isInInputFrame()) {
        queueMicrotask(() => {
          if (isInInputFrame()) drawBottomRuleBelow();
        });
      }
    };
  }

  // Re-render bottom rule on terminal resize.
  process.stdout.on("resize", () => {
    if (isInInputFrame()) drawBottomRuleBelow();
  });

  openInputFrame();
  rl.prompt();

  rl.on("line", async (raw) => {
    closeInputFrame();
    const line = raw.trim();
    if (!line) { openInputFrame(); rl.prompt(); return; }

    history.push(line);
    saveHistory(history);

    // ----- REPL-only commands -----
    if (line === "exit" || line === "quit") {
      rl.close();
      return;
    }
    if (line === "clear") {
      process.stdout.write("\x1b[2J\x1b[H");
      openInputFrame();
      rl.prompt();
      return;
    }
    if (line === "help") {
      console.log(REPL_HELP);
      openInputFrame();
      rl.prompt();
      return;
    }
    if (line.startsWith("use ")) {
      const target = line.slice(4).trim();
      if (target === "--reset") {
        delete state.activeAssistant;
        delete state.activeProject;
        conversationId = undefined;
        console.log(c.dim("Cleared assistant, project, and conversation context."));
      } else if (target.startsWith("@")) {
        state.activeAssistant = target.slice(1);
        console.log(c.dim(`Active assistant: @${state.activeAssistant}`));
      } else if (target.startsWith("#")) {
        state.activeProject = target.slice(1);
        console.log(c.dim(`Active project: #${state.activeProject}`));
      } else {
        console.log(c.yellow("Usage: use @<assistant> | #<project> | --reset"));
      }
      rl.setPrompt(buildPrompt(state));
      openInputFrame();
      rl.prompt();
      return;
    }

    // ----- Plan/Act mode commands -----
    // Handled in REPL (not commander) so they update prompt + persist immediately.
    if (line === "/plan" || line === "plan") {
      setMode("plan");
      console.log(c.dim("mode → ") + renderModeLabel("plan") + c.dim("  (read-only, no execution)"));
      rl.setPrompt(buildPrompt(state));
      openInputFrame();
      rl.prompt();
      return;
    }
    if (line === "/act" || line === "act") {
      setMode("act");
      console.log(c.dim("mode → ") + renderModeLabel("act") + c.dim("   (full execution permitted)"));
      rl.setPrompt(buildPrompt(state));
      openInputFrame();
      rl.prompt();
      return;
    }
    if (line === "/mode" || line === "mode") {
      console.log(c.dim("current mode: ") + renderModeLabel(getMode()));
      openInputFrame();
      rl.prompt();
      return;
    }

    // ----- Privacy commands -----
    // /private toggles Private mode for this REPL session; /standard
    // forces it back off. State is in-memory and resets on REPL exit
    // (matches dashboard's per-conversation behavior).
    if (line === "/private") {
      state.privacyOn = !state.privacyOn;
      console.log(c.dim("privacy → ") + (state.privacyOn ? c.green("Private (local workstation only)") : c.dim("Standard")));
      rl.setPrompt(buildPrompt(state));
      openInputFrame();
      rl.prompt();
      return;
    }
    if (line === "/standard") {
      state.privacyOn = false;
      console.log(c.dim("privacy → Standard"));
      rl.setPrompt(buildPrompt(state));
      openInputFrame();
      rl.prompt();
      return;
    }

    // ----- Determine: CLI command or free-text chat? -----
    // Slash-prefixed input (e.g., "/status") is always a command (strip the slash).
    // Input whose first token is a known CLI command name → commander.
    // Everything else → send as a chat message to POST /v1/chat.
    let tokens = tokenize(line);
    const firstToken = tokens[0]?.toLowerCase() ?? "";

    const isSlashCommand = line.startsWith("/");
    if (isSlashCommand) {
      // Strip the leading slash: "/status" → "status"
      tokens[0] = firstToken.slice(1);
    }

    const isKnownCommand = isSlashCommand || KNOWN_COMMANDS.has(firstToken);

    if (isKnownCommand) {
      // Inject session context for the chat command
      if (tokens[0] === "chat") {
        if (state.activeAssistant) {
          tokens = ["chat", "--assistant", state.activeAssistant, ...tokens.slice(1)];
        }
        if (state.activeProject) {
          tokens = [...tokens, "--project", state.activeProject];
        }
      }

      try {
        await tooling(async () => {
          await program.parseAsync(["node", "sandcastles", ...tokens]);
        }, { finalMessage: "Done" });
      } catch (err) {
        const e = err as { code?: string; message?: string };
        if (e.code !== "commander.helpDisplayed" && e.code !== "commander.version" && e.code !== "commander.help") {
          errorTurn(e.message ?? String(err));
        }
      }
      openInputFrame();
    } else {
      // Free-text chat: send the entire line as a message
      userTurn(line);
      try {
        const result = await thinking(async (s) => {
          const r = await client.chat(line, {
            assistant: state.activeAssistant,
            conversationId,
            mode: getMode(),
            privacy: state.privacyOn ? "required" : undefined,
          });
          if (r?.tokens?.output) s.tokens = r.tokens.output;
          return r;
        }, { finalMessage: null });
        conversationId = result.conversation_id;
        assistantTurn(result.response, {
          elapsed: `${Math.round((result.latency_ms || 0) / 1000)}s`,
          inputTokens: result?.tokens?.input ?? 0,
          outputTokens: result?.tokens?.output ?? 0,
          verb: pickPastTenseVerb(),
        });
        openInputFrame();
      } catch (err) {
        errorTurn(err instanceof Error ? err.message : String(err));
        openInputFrame();
      }
    }

    rl.prompt();
  });

  rl.on("close", () => {
    console.log(c.dim("Goodbye."));
    process.exit(0);
  });
}
