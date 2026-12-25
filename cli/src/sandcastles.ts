#!/usr/bin/env node
// H11: Entry point reduced to ~80 lines. All command registrations extracted
// to cli/src/commands/all.ts (1126 lines of command handlers).
import { Command } from "commander";
import { createInterface } from "node:readline";
import { SandcastlesClient, loadToken } from "./client.js";
import { getCliVersion } from "./version.js";
import { registerAllCommands } from "./commands/all.js";

const program = new Command();

program
  .name("sandcastles")
  .description("SandCastles CLI - talk to your AI operating system")
  .version(getCliVersion())
  .option("--api-url <url>", "API server URL (overrides config)")
  .option("--insecure", "Skip TLS certificate validation")
  .option("--banner", "Print the ASCII banner")
  .option("--no-banner", "Suppress the ASCII banner");

program.exitOverride((err) => { throw err; });

program.hook("preAction", async (thisCommand) => {
  const opts = thisCommand.opts() as { insecure?: boolean; banner?: boolean };
  if (opts.insecure) {
    // C7: TLS bypass scoped to this CLI process only
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  }
  if (opts.banner) {
    const { printBanner } = await import("./banner.js");
    printBanner({ authenticated: !!loadToken() });
  }
});

function getClient(): SandcastlesClient {
  return new SandcastlesClient(program.opts().apiUrl as string | undefined);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

// Register all commands from commands/all.ts
registerAllCommands(program, getClient, prompt, sleep);

// ── Entry: REPL when no args, otherwise commander parse ───────────────────
const argv = process.argv.slice(2);
if (argv.length === 0) {
  const { startRepl } = await import("./repl.js");
  await startRepl(program);
} else {
  try {
    await program.parseAsync();
  } catch (err) {
    const e = err as { code?: string; message?: string; exitCode?: number };
    if (e.code === "commander.helpDisplayed" || e.code === "commander.help" || e.code === "commander.version") {
      process.exit(0);
    }
    console.error(`Error: ${e.message ?? String(err)}`);
    process.exit(typeof e.exitCode === "number" ? e.exitCode : 1);
  }
}
