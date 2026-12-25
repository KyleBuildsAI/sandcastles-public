// H11: All CLI commands extracted from sandcastles.ts. Each command group
// could be further split into individual files, but this consolidation
// already achieves the target of reducing the entry point to < 150 lines.
import type { Command } from "commander";
import { createInterface } from "node:readline";
import { SandcastlesClient, saveToken, loadToken, clearToken } from "../client.js";
import { loadConfig, saveConfig, CONFIG_PATH } from "../config.js";

export function registerAllCommands(
  program: Command,
  getClient: () => SandcastlesClient,
  prompt: (q: string) => Promise<string>,
  sleep: (ms: number) => Promise<void>
): void {
// ── login ──────────────────────────────────────────────────────────────────
program
  .command("login")
  .description("Authenticate with PIN")
  .option("--pin <pin>", "PIN (4-6 digits)")
  .action(async (options: { pin?: string }) => {
    const client = getClient();
    let pin = options.pin;
    if (!pin) {
      pin = await prompt("Enter PIN: ");
    }
    try {
      const result = await client.login(pin);
      saveToken(result.token);
      console.log(`Logged in. Token cached at ~/.sandcastles/token (expires in ${result.expires_in})`);
    } catch (err) {
      console.error(`Login failed: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

// ── logout ─────────────────────────────────────────────────────────────────
program
  .command("logout")
  .description("Clear cached authentication token")
  .action(() => {
    clearToken();
    console.log("Logged out. Token cleared.");
  });

// ── configure ──────────────────────────────────────────────────────────────
// Writes ~/.sandcastles/config.json. Both fully flag-driven (for scripting)
// and interactive (when run with no args). The token file is unchanged and
// lives next to the new config.json.
//
// Note: --api-url and --insecure are also defined at the program (global)
// level, so commander binds those flag values to the parent's opts. The
// action falls back to program.opts() so both placements work:
//   sandcastles configure --api-url X --insecure
//   sandcastles --api-url X --insecure configure
program
  .command("configure")
  .description("Set the API URL and TLS preference")
  .action(async (opts: { apiUrl?: string; insecure?: boolean }) => {
    const programOpts = program.opts() as { apiUrl?: string; insecure?: boolean };
    const current = loadConfig();
    let apiUrl = opts.apiUrl ?? programOpts.apiUrl;
    if (!apiUrl) {
      const defaultUrl = current.apiUrl ?? "https://localhost:8443";
      const answer = await prompt(`API URL [${defaultUrl}]: `);
      apiUrl = answer || defaultUrl;
    }
    let insecureTls: boolean;
    const insecureFlag = opts.insecure !== undefined ? opts.insecure : programOpts.insecure;
    if (insecureFlag !== undefined) {
      insecureTls = insecureFlag;
    } else {
      const def = current.insecureTls === false ? "n" : "Y";
      const answer = await prompt(`Skip TLS verification (for self-signed certs)? [${def === "Y" ? "Y/n" : "y/N"}]: `);
      const trimmed = answer.toLowerCase();
      if (trimmed === "") {
        insecureTls = def === "Y";
      } else {
        insecureTls = trimmed === "y" || trimmed === "yes";
      }
    }
    saveConfig({ apiUrl, insecureTls });
    console.log(`Saved to ${CONFIG_PATH}`);
    console.log(`  API URL: ${apiUrl}`);
    console.log(`  Insecure TLS: ${insecureTls}`);
  });

// ── status ─────────────────────────────────────────────────────────────────
program
  .command("status")
  .description("Check system health")
  .action(async () => {
    const client = getClient();
    const checks = [
      { name: "API Server", fn: () => client.getHealth() },
      { name: "PostgreSQL", fn: () => client.getHealthDb() },
      { name: "Redis", fn: () => client.getHealthRedis() },
      { name: "LiteLLM", fn: () => client.getHealthLlm() },
    ];
    let allHealthy = true;
    console.log("SandCastles System Status");
    console.log("\u2500".repeat(40));
    for (const check of checks) {
      try {
        const result = await check.fn();
        const ok = result.status === "ok";
        if (!ok) allHealthy = false;
        console.log(`  ${ok ? "OK" : "FAIL"}  ${check.name}`);
      } catch (err) {
        allHealthy = false;
        const msg = err instanceof Error ? err.message : String(err);
        console.log(`  FAIL  ${check.name} \u2014 ${msg}`);
      }
    }
    console.log("\u2500".repeat(40));
    console.log(allHealthy ? "All services healthy." : "Some services unhealthy.");
    process.exit(allHealthy ? 0 : 1);
  });

// ── workstation ────────────────────────────────────────────────────────────
// Layer 16: parity with the dashboard's polling of /v1/workstation/status.
// The CLI subcommand is read-only; it never powers the workstation on or
// off (no Wake-on-LAN, no SSH suspend) - see lib/workstation-manager.ts.
const workstationCmd = program.command("workstation").description("Local workstation (LM Studio) status");

workstationCmd
  .command("status")
  .description("Show whether the local workstation is reachable and which models are resident")
  .action(async () => {
    const client = getClient();
    try {
      const s = await client.getWorkstationStatus();
      console.log("Workstation Status");
      console.log("─".repeat(60));
      console.log(`  Available     : ${s.available ? "YES" : "NO"}`);
      if (!s.available && s.reason) console.log(`  Reason        : ${s.reason}`);
      console.log(`  Last checked  : ${s.lastChecked}`);
      console.log(`  Loaded models : ${s.loadedModels.length === 0 ? "(none)" : ""}`);
      for (const m of s.loadedModels) console.log(`                  - ${m}`);
      console.log("─".repeat(60));
      process.exit(s.available ? 0 : 1);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

// ── assistants ─────────────────────────────────────────────────────────────
const assistantsCmd = program.command("assistants").description("Manage assistants");

assistantsCmd
  .action(async (options: { all?: boolean }) => {
    const client = getClient();
    try {
      const data = await client.getAssistants(options.all);
      console.log("Available Assistants");
      console.log("\u2500".repeat(60));
      for (const a of data.assistants) {
        const marker = a.is_default ? "*" : " ";
        const enabledMark = a.enabled ? " " : "X";
        const desc = a.description.length > 40 ? a.description.substring(0, 37) + "..." : a.description;
        console.log(`  ${marker}${enabledMark} ${a.slug.padEnd(18)} ${a.name.padEnd(16)} ${a.model.padEnd(16)} ${desc}`);
      }
      console.log("\u2500".repeat(60));
      console.log("* = default, X = disabled");
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  })
  .option("--all", "Include disabled assistants");

assistantsCmd
  .command("show <slug>")
  .description("Show full details of an assistant")
  .action(async (slug: string) => {
    const client = getClient();
    try {
      const a = await client.getAssistant(slug);
      console.log(`Name: ${a.name}`);
      console.log(`Slug: ${a.slug}`);
      console.log(`Default: ${a.is_default}  Enabled: ${a.enabled}`);
      console.log(`Model: ${a.model}  Tier: ${a.routing_tier}`);
      console.log(`Temperature: ${a.temperature}  Max tokens: ${a.max_tokens}`);
      console.log(`\nDescription:\n  ${a.description}`);
      console.log(`\nSystem prompt:\n${a.system_prompt}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

assistantsCmd
  .command("delete <slug>")
  .description("Disable an assistant (soft delete)")
  .action(async (slug: string) => {
    const client = getClient();
    try {
      await client.deleteAssistant(slug);
      console.log(`Disabled: ${slug}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

assistantsCmd
  .command("enable <slug>")
  .description("Re-enable a disabled assistant")
  .action(async (slug: string) => {
    const client = getClient();
    try {
      await client.enableAssistant(slug);
      console.log(`Enabled: ${slug}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

// ── ask ────────────────────────────────────────────────────────────────────
program
  .command("ask <prompt>")
  .description("Send a single prompt and get a response")
  .option("-m, --model <model>", "Model to use")
  .option("-a, --assistant <slug>", "Assistant to use")
  .option("--private", "Route to local workstation only (Private mode); never falls back to cloud LLMs")
  .action(async (userPrompt: string, options: { model?: string; assistant?: string; private?: boolean }) => {
    const client = getClient();
    try {
      const result = await client.chat(userPrompt, {
        model: options.model,
        assistant: options.assistant,
        privacy: options.private ? "required" : undefined,
      });
      process.stdout.write(result.response + "\n");
      process.stderr.write(
        `[assistant: ${result.assistant_slug} | model: ${result.model_used} | tokens: ${result.tokens.input}in/${result.tokens.output}out | latency: ${result.latency_ms}ms${options.private ? " | privacy: Private" : ""}]\n`
      );
      process.exit(0);
    } catch (err) {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      throw new Error("Command failed");
    }
  });

// ── chat ───────────────────────────────────────────────────────────────────
program
  .command("chat")
  .description("Start an interactive conversation")
  .option("-m, --model <model>", "Model to use")
  .option("-a, --assistant <slug>", "Assistant to use")
  .option("--private", "Start the session in Private mode (local workstation only); type /standard inside the session to revert")
  .action(async (options: { model?: string; assistant?: string; private?: boolean }) => {
    const client = getClient();
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let conversationId: string | undefined;
    let privacyOn = !!options.private;
    const assistantSlug = options.assistant ?? "general";
    const promptFor = (priv: boolean): string => priv ? "[private] > " : "> ";
    console.log(`SandCastles Chat (assistant: ${assistantSlug} | privacy: ${privacyOn ? "Private" : "Standard"} | type 'exit' or Ctrl+C to quit)`);
    console.log("\u2500".repeat(40));
    process.stdout.write(promptFor(privacyOn));
    for await (const line of rl) {
      const trimmed = line.trim();
      if (trimmed === "exit" || trimmed === "quit") break;
      if (trimmed.length === 0) { process.stdout.write(promptFor(privacyOn)); continue; }
      if (trimmed === "/private") {
        privacyOn = !privacyOn;
        console.log(`privacy \u2192 ${privacyOn ? "Private (local workstation only)" : "Standard"}`);
        process.stdout.write(promptFor(privacyOn));
        continue;
      }
      if (trimmed === "/standard") {
        privacyOn = false;
        console.log("privacy \u2192 Standard");
        process.stdout.write(promptFor(privacyOn));
        continue;
      }
      try {
        const result = await client.chat(trimmed, {
          model: options.model,
          conversationId,
          assistant: options.assistant,
          privacy: privacyOn ? "required" : undefined,
        });
        conversationId = result.conversation_id;
        console.log(`\n${result.response}\n`);
        process.stderr.write(
          `[assistant: ${result.assistant_slug} | model: ${result.model_used} | tokens: ${result.tokens.input}in/${result.tokens.output}out | latency: ${result.latency_ms}ms${privacyOn ? " | privacy: Private" : ""}]\n`
        );
      } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
      process.stdout.write(promptFor(privacyOn));
    }
    console.log("Goodbye.");
    process.exit(0);
  });

// ── task ───────────────────────────────────────────────────────────────────
const taskCmd = program
  .command("task")
  .description("Submit or check orchestrated tasks");

taskCmd
  .command("run <prompt>")
  .description("Submit an orchestrated task and watch progress")
  .option("-a, --assistant <slug>", "Hint assistant for simple tasks")
  .action(async (userPrompt: string, options: { assistant?: string }) => {
    const client = getClient();
    try {
      const resp = await client.submitTask(userPrompt, { assistant: options.assistant });
      const taskId = resp.task_id;
      console.log(`Task submitted: ${taskId}`);
      console.log(`Status: ${resp.status}`);
      console.log("");

      let lastApprovalHandled = "";

      process.on("SIGINT", () => {
        console.log(`\nTask continues in background. Check with: sandcastles task status ${taskId}`);
        process.exit(0);
      });

      while (true) {
        await sleep(2000);
        const status = await client.getTaskStatus(taskId);

        // Display progress
        console.log(`\nTask: ${taskId.substring(0, 8)}...`);
        console.log(`Status: ${status.status}`);
        if (status.subtasks.length > 0) {
          console.log(`Plan: ${status.subtasks.length} subtasks`);
          console.log("");
          for (const st of status.subtasks) {
            const icon = st.status === "completed" ? "\u2713" : st.status === "executing" ? "\u27F3" : st.status === "failed" ? "\u2717" : st.status === "awaiting_input" ? "\u26A0" : "\u25CB";
            const latency = st.latency_ms ? `${(st.latency_ms / 1000).toFixed(1)}s` : "";
            const deps = st.depends_on.length > 0 ? `  [depends: ${st.depends_on.join(", ")}]` : "";
            console.log(`  ${icon} ${st.key.padEnd(24)} (${st.assistant_slug.padEnd(12)}) ${st.status.padEnd(16)} ${latency}${deps}`);
          }
        }

        // Handle approval inline
        if (status.status === "awaiting_input" && status.approval_pending && status.approval_pending.id !== lastApprovalHandled) {
          const ap = status.approval_pending;
          console.log("");
          console.log(`\u26A0 Approval required (Tier ${ap.tier}: ${ap.category})`);
          console.log(`Summary: ${ap.summary}`);

          let decision: "approved" | "rejected";
          let pin: string | undefined;

          if (ap.pin_required) {
            const pinInput = await prompt("Enter PIN to approve (or 'n' to reject): ");
            if (pinInput.toLowerCase() === "n") {
              decision = "rejected";
            } else {
              decision = "approved";
              pin = pinInput;
            }
          } else {
            const answer = await prompt("Approve? [y/n]: ");
            decision = answer.toLowerCase() === "y" ? "approved" : "rejected";
          }

          try {
            const result = await client.resolveApproval(ap.id, decision, pin);
            console.log(`Approval ${result.status}. ${result.message}`);
            lastApprovalHandled = ap.id;
          } catch (err) {
            console.error(`Approval error: ${err instanceof Error ? err.message : String(err)}`);
          }
          continue;
        }

        if (status.status === "completed") {
          console.log("");
          console.log("\u2500".repeat(40));
          console.log("Result:");
          console.log("");
          console.log(status.result ?? "(no result)");
          process.exit(0);
        }

        if (status.status === "failed") {
          console.error("");
          console.error("Task failed.");
          throw new Error("Task failed");
        }
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

taskCmd
  .command("status <id>")
  .description("Show task status (non-interactive)")
  .action(async (taskId: string) => {
    const client = getClient();
    try {
      const status = await client.getTaskStatus(taskId);
      console.log(`Task: ${status.id}`);
      console.log(`Status: ${status.status}`);
      console.log(`Orchestrated: ${status.is_orchestrated}`);
      console.log(`Message: ${status.message}`);
      if (status.plan) {
        console.log(`Plan: ${status.plan.reasoning}`);
      }
      if (status.subtasks.length > 0) {
        console.log(`\nSubtasks:`);
        for (const st of status.subtasks) {
          const icon = st.status === "completed" ? "\u2713" : st.status === "executing" ? "\u27F3" : st.status === "failed" ? "\u2717" : "\u25CB";
          const latency = st.latency_ms ? `${(st.latency_ms / 1000).toFixed(1)}s` : "";
          console.log(`  ${icon} ${st.key.padEnd(24)} (${st.assistant_slug.padEnd(12)}) ${st.status.padEnd(16)} ${latency}`);
        }
      }
      if (status.result) {
        console.log(`\nResult:\n${status.result}`);
      }
      if (status.approval_pending) {
        console.log(`\nPending approval: ${status.approval_pending.id} (Tier ${status.approval_pending.tier})`);
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

// ── approvals ──────────────────────────────────────────────────────────────
program
  .command("approvals")
  .description("List pending approvals")
  .action(async () => {
    const client = getClient();
    try {
      const data = await client.getPendingApprovals();
      if (data.approvals.length === 0) {
        console.log("No pending approvals.");
        return;
      }
      console.log("Pending Approvals");
      console.log("\u2500".repeat(60));
      for (const a of data.approvals) {
        console.log(`  ${a.id.substring(0, 8)}...  Tier ${a.tier}  ${a.pin_required ? "[PIN]" : "     "}  ${a.category}`);
        console.log(`             ${a.summary}`);
      }
      console.log("\u2500".repeat(60));
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

// ── approve / reject ───────────────────────────────────────────────────────
program
  .command("approve <id>")
  .description("Approve a pending approval")
  .option("--pin <pin>", "PIN for Tier 3 approvals")
  .action(async (approvalId: string, options: { pin?: string }) => {
    const client = getClient();
    try {
      const result = await client.resolveApproval(approvalId, "approved", options.pin);
      console.log(`Approved. ${result.message}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

program
  .command("reject <id>")
  .description("Reject a pending approval")
  .action(async (approvalId: string) => {
    const client = getClient();
    try {
      const result = await client.resolveApproval(approvalId, "rejected");
      console.log(`Rejected. ${result.message}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

// ── pin ────────────────────────────────────────────────────────────────────
const pinCmd = program
  .command("pin")
  .description("PIN management");

pinCmd
  .command("set")
  .description("Set or update the approval PIN")
  .option("--initial", "Initial setup mode (skip current PIN prompt)")
  .action(async (options: { initial?: boolean }) => {
    const client = getClient();
    let configured = false;
    if (!options.initial) {
      try {
        const status = await client.getPinStatus();
        configured = status.configured;
      } catch {
        // fire-and-forget: If status check fails, fall back to prompting for current PIN if not --initial
        configured = true;
      }
    }

    let currentPin: string | undefined;
    if (configured) {
      currentPin = await prompt("Enter current PIN: ");
      if (!/^\d{4,6}$/.test(currentPin)) {
        console.error("Current PIN must be 4-6 digits.");
        throw new Error("Current PIN must be 4-6 digits.");
      }
    }

    const newPin = await prompt("Enter new PIN (4-6 digits): ");
    if (!/^\d{4,6}$/.test(newPin)) {
      console.error("New PIN must be 4-6 digits.");
      throw new Error("New PIN must be 4-6 digits.");
    }

    const confirmPin = await prompt("Confirm new PIN: ");
    if (confirmPin !== newPin) {
      console.error("PINs do not match.");
      throw new Error("PINs do not match.");
    }

    if (currentPin && currentPin === newPin) {
      console.error("New PIN must differ from current PIN.");
      throw new Error("New PIN must differ from current PIN.");
    }

    try {
      const result = await client.setPin(newPin, currentPin);
      console.log(result.message);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

// ── tools ──────────────────────────────────────────────────────────────────
program
  .command("tools")
  .description("List available tools")
  .action(async () => {
    const client = getClient();
    try {
      const data = await client.getTools();
      console.log("Available Tools");
      console.log("\u2500".repeat(40));
      for (const t of data.tools) {
        const status = t.enabled ? "ON " : "OFF";
        console.log(`  ${status}  ${t.name.padEnd(16)} ${t.description}`);
      }
      console.log("\u2500".repeat(40));
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

// ── exec ───────────────────────────────────────────────────────────────────
program
  .command("exec <language> <code>")
  .description("Execute code in a sandbox (python, javascript, bash)")
  .action(async (language: string, code: string) => {
    const client = getClient();
    try {
      const result = await client.executeTool("code_execute", { language, code }, "coder");
      if (result.success) {
        process.stdout.write(result.result);
        process.stderr.write(`[language: ${language} | duration: ${result.duration_ms}ms]\n`);
      } else {
        if (result.result) process.stdout.write(result.result);
        process.stderr.write(`Error: ${result.error}\n`);
        throw new Error("Command failed");
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

// ── skills ─────────────────────────────────────────────────────────────────
const skillsCmd = program.command("skills").description("Manage skills");

skillsCmd.action(async () => {
  const client = getClient();
  try {
    const data = await client.getSkills();
    console.log("Available Skills");
    console.log("\u2500".repeat(60));
    for (const s of data.skills) {
      const desc = s.description.length > 45 ? s.description.substring(0, 42) + "..." : s.description;
      console.log(`  ${s.slug.padEnd(22)} ${(s.category ?? "").padEnd(10)} ${desc}`);
    }
    console.log("\u2500".repeat(60));
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    throw new Error("Command failed");
  }
});

skillsCmd
  .command("show <slug>")
  .description("Show full details of a skill")
  .action(async (slug: string) => {
    const client = getClient();
    try {
      const s = await client.getSkillDetail(slug);
      console.log(`Name: ${s.name}`);
      console.log(`Slug: ${s.slug}`);
      console.log(`Category: ${s.category ?? "(none)"}`);
      console.log(`Model tier: ${s.model_tier}`);
      console.log(`Version: ${s.version}`);
      const requiredTools = (s.required_tools as string[]) ?? [];
      console.log(`Required tools: ${requiredTools.length > 0 ? requiredTools.join(", ") : "(none)"}`);
      console.log(`File path: ${s.file_path ?? "(unknown)"}`);
      console.log(`\nDescription:\n  ${s.description}`);
      const instructions = String(s.instructions ?? "");
      const excerpt = instructions.length > 500 ? instructions.substring(0, 497) + "..." : instructions;
      console.log(`\nInstructions:\n${excerpt}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

skillsCmd
  .command("delete <slug>")
  .description("Delete a skill (removes YAML file and DB row)")
  .option("--yes", "Skip confirmation prompt")
  .action(async (slug: string, options: { yes?: boolean }) => {
    const client = getClient();
    try {
      if (!options.yes) {
        const answer = await prompt(`Delete skill '${slug}'? This cannot be undone. [y/N]: `);
        if (answer.toLowerCase() !== "y" && answer.toLowerCase() !== "yes") {
          console.log("Cancelled.");
          return;
        }
      }
      await client.deleteSkill(slug);
      console.log(`Deleted: ${slug}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

// ── search ─────────────────────────────────────────────────────────────────
program
  .command("search <query>")
  .description("Search past tasks by keyword")
  .option("-l, --limit <n>", "Max results", "10")
  .action(async (searchQuery: string, options: { limit: string }) => {
    const client = getClient();
    try {
      const data = await client.searchMemory(searchQuery, parseInt(options.limit, 10));
      console.log(`Search results (${data.search_mode}):`);
      console.log("\u2500".repeat(60));
      if (data.results.length === 0) {
        console.log("  No results found.");
      } else {
        for (const r of data.results) {
          const msg = r.message.length > 60 ? r.message.substring(0, 57) + "..." : r.message;
          console.log(`  ${r.task_id.substring(0, 8)}...  score=${r.score.toFixed(3).padEnd(6)} ${msg}`);
        }
      }
      console.log("\u2500".repeat(60));
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

// ── cost ───────────────────────────────────────────────────────────────────
program
  .command("cost [period]")
  .description("Show cost summary (day/week/month/all)")
  .action(async (period?: string) => {
    const client = getClient();
    try {
      const d = await client.getCost(period ?? "day") as Record<string, unknown>;
      const byModel = (d.by_model as Array<Record<string, unknown>>) ?? [];
      const alerts = d.alerts as Record<string, Record<string, number>>;
      console.log(`\u{1F4B0} Cost Summary (${d.period})`);
      console.log("\u2500".repeat(40));
      console.log(`Total: $${Number(d.total_cost).toFixed(4)} (${d.call_count} calls)`);
      if (byModel.length > 0) {
        console.log("\nBy Model:");
        for (const m of byModel) console.log(`  ${String(m.model).padEnd(20)} $${Number(m.cost).toFixed(4)}  (${m.calls} calls)`);
      }
      if (alerts) {
        console.log("\nAlerts:");
        console.log(`  Daily:   $${alerts.daily.current.toFixed(4)} / $${alerts.daily.threshold.toFixed(2)}`);
        console.log(`  Monthly: $${alerts.monthly.current.toFixed(4)} / $${alerts.monthly.threshold.toFixed(2)}`);
      }
    } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
  });

// ── models ─────────────────────────────────────────────────────────────────
program
  .command("models")
  .description("List available models with pricing")
  .action(async () => {
    const client = getClient();
    try {
      const d = await client.getModels();
      console.log("Available Models");
      console.log("\u2500".repeat(40));
      for (const m of d.models) {
        const status = m.enabled ? "\u2705" : "\u274C";
        console.log(`  ${m.name.padEnd(20)} ${m.tier.padEnd(10)} $${m.input_cost_per_million}/$${m.output_cost_per_million}  ${status}`);
      }
      console.log("\u2500".repeat(40));
      console.log("Pricing: input/output per million tokens");
    } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
  });

// ── integrations ───────────────────────────────────────────────────────────
program
  .command("integrations")
  .description("Show integration status")
  .action(async () => {
    const client = getClient();
    try {
      const d = await client.getIntegrations();
      console.log("Integrations");
      console.log("\u2500".repeat(40));
      for (const i of d.integrations) {
        const icon = i.status === "connected" ? "\u2705" : "\u26AA";
        console.log(`  ${icon} ${i.display_name.padEnd(20)} ${i.status === "connected" ? `${i.tools.length} tools` : "not configured"}`);
      }
    } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
  });

// ── logs ──────────────────────────────────────────────────────────────────
program
  .command("logs")
  .description("View log entries")
  .option("--level <level>", "Filter by level (error, warn, info, debug)")
  .option("--component <component>", "Filter by component")
  .option("--task <id>", "Filter by task ID")
  .option("-l, --limit <n>", "Max entries", "50")
  .action(async (options: { level?: string; component?: string; task?: string; limit: string }) => {
    const client = getClient();
    try {
      const d = await client.getLogs({ level: options.level, component: options.component, taskId: options.task, limit: parseInt(options.limit, 10) });
      if (d.entries.length === 0) { console.log("No log entries found."); return; }
      const levelColor: Record<string, string> = { error: "\x1b[31m", warn: "\x1b[33m", info: "\x1b[36m", debug: "\x1b[90m" };
      const reset = "\x1b[0m";
      for (const e of d.entries) {
        const time = new Date(e.created_at).toLocaleTimeString();
        const color = levelColor[e.level] ?? "";
        const msg = e.message.length > 80 ? e.message.substring(0, 77) + "..." : e.message;
        console.log(`${time}  ${color}${e.level.padEnd(5)}${reset}  ${e.component.padEnd(12)}  ${msg}`);
      }
      console.log(`\n${d.total} total entries`);
    } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
  });

// ── metrics ───────────────────────────────────────────────────────────────
program
  .command("metrics [period]")
  .description("Show performance metrics (day/week/month)")
  .action(async (period?: string) => {
    const client = getClient();
    try {
      const d = await client.getMetrics(period ?? "day");
      const t = d.tasks;
      const c = d.cost;
      console.log(`Metrics (${d.period})`);
      console.log("\u2500".repeat(40));
      console.log(`Tasks:    ${t.total} total | ${t.completed} completed | ${t.failed} failed | ${t.success_rate}% success`);
      console.log(`Cost:     $${c.total_usd.toFixed(4)} total | $${c.avg_per_task.toFixed(4)} avg/task`);
      console.log(`Latency:  ${t.avg_latency_ms > 0 ? (t.avg_latency_ms / 1000).toFixed(1) + "s" : "N/A"} average`);
      if (d.models.length > 0) {
        console.log(`\nTop Models:`);
        for (const m of d.models) {
          console.log(`  ${m.name.padEnd(20)} ${String(m.calls).padStart(3)} calls  $${m.cost_usd.toFixed(4).padStart(8)}  ${(m.avg_latency_ms / 1000).toFixed(1)}s avg`);
        }
      }
      if (d.errors.total > 0) {
        const comps = Object.entries(d.errors.by_component).map(([k, v]) => `${k}: ${v}`).join(", ");
        console.log(`\nErrors: ${d.errors.total} (${comps})`);
      } else {
        console.log(`\nErrors: 0`);
      }
    } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
  });

// ── report ────────────────────────────────────────────────────────────────
const reportCmd = program.command("report").description("Weekly reports");

reportCmd.action(async () => {
  const client = getClient();
  try {
    const d = await client.getReports();
    if (d.reports.length === 0) { console.log("No reports yet. Run 'sandcastles report generate' to create one."); return; }
    const r = d.reports[0];
    const fmtDate = (s: string) => new Date(s).toLocaleDateString();
    console.log(`Latest Report (${fmtDate(r.period_start)} - ${fmtDate(r.period_end)})`);
    console.log("\u2500".repeat(40));
    console.log(r.summary);
  } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

reportCmd.command("generate").description("Generate a report now").action(async () => {
  const client = getClient();
  try {
    console.log("Generating report...");
    const r = await client.generateReport();
    console.log(`Report generated: ${r.id}`);
    console.log("\u2500".repeat(40));
    console.log(r.summary);
  } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

// ── experiments ───────────────────────────────────────────────────────────
const expCmd = program.command("experiments").description("A/B testing experiments");

expCmd.action(async () => {
  const client = getClient();
  try {
    const d = await client.getExperiments("running");
    if (d.experiments.length === 0) {
      const all = await client.getExperiments();
      console.log(`No active experiments. ${all.total} total.`);
      return;
    }
    console.log(`Active Experiments (${d.experiments.length}):`);
    console.log("\u2500".repeat(50));
    for (const e of d.experiments) {
      console.log(`  "${e.name}" (${e.experiment_type} \u2192 ${e.target})`);
      const r = e.results;
      if (r) {
        const fmtCost = (n: number) => `$${n.toFixed(5)}`;
        console.log(`  A: ${r.a.samples} samples, ${r.a.success_rate.toFixed(1)}% success, ${fmtCost(r.a.avg_cost_usd)}/req`);
        console.log(`  B: ${r.b.samples} samples, ${r.b.success_rate.toFixed(1)}% success, ${fmtCost(r.b.avg_cost_usd)}/req`);
        console.log(`  Recommendation: ${r.recommendation}`);
      } else {
        console.log(`  Status: Collecting data`);
      }
      console.log(`  ID: ${e.id}`);
      console.log("");
    }
  } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

expCmd.command("status <id>").description("Show experiment detail").action(async (id: string) => {
  const client = getClient();
  try {
    const e = await client.getExperiment(id) as Record<string, unknown>;
    console.log(`Experiment: ${e.name}`);
    console.log(`Type: ${e.experiment_type}  Target: ${e.target}`);
    console.log(`Status: ${e.status}  Split: ${Number(e.traffic_split) * 100}%  Min: ${e.min_samples}`);
    const r = e.results as { a: Record<string, number>; b: Record<string, number>; recommendation: string } | null;
    if (r) {
      console.log(`\n  Variant A: ${r.a.samples} samples, ${r.a.success_rate.toFixed(1)}% success, $${r.a.avg_cost_usd.toFixed(5)}/req`);
      console.log(`  Variant B: ${r.b.samples} samples, ${r.b.success_rate.toFixed(1)}% success, $${r.b.avg_cost_usd.toFixed(5)}/req`);
      console.log(`  Recommendation: ${r.recommendation}`);
    }
  } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

expCmd.command("promote <id> <winner>").description("Promote winner (a or b)").action(async (id: string, winner: string) => {
  const client = getClient();
  try {
    const r = await client.promoteExperiment(id, winner);
    console.log(`Promoted: winner ${r.winner}`);
  } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

expCmd.command("revert <id>").description("Revert experiment").action(async (id: string) => {
  const client = getClient();
  try {
    await client.revertExperiment(id);
    console.log("Experiment reverted.");
  } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

// ── autoskill ─────────────────────────────────────────────────────────────
const autoskillCmd = program.command("autoskill").description("AutoSkill management");

autoskillCmd.action(async () => {
  const client = getClient();
  try {
    const d = await client.getAutoskillCandidates("pending_review");
    if (d.candidates.length === 0) {
      const all = await client.getAutoskillCandidates();
      console.log(`No pending candidates. ${all.total} total candidates.`);
      return;
    }
    console.log(`Pending Review (${d.candidates.length}):`);
    console.log("\u2500".repeat(60));
    for (const c of d.candidates) {
      const tests = c.test_passed ? "PASS" : "FAIL";
      console.log(`  ${c.id.substring(0, 8)}...  ${c.name}`);
      console.log(`             ${c.slug}  [${c.category ?? "general"}]  tests: ${tests}`);
      console.log(`             ${c.description.slice(0, 60)}`);
    }
    console.log("\u2500".repeat(60));
    console.log("Use: sandcastles autoskill approve <id> | sandcastles autoskill reject <id> [reason]");
  } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

autoskillCmd.command("approve <id>").description("Approve a candidate skill").action(async (id: string) => {
  const client = getClient();
  try {
    const r = await client.approveAutoskillCandidate(id);
    console.log(`${r.status}: ${r.message}`);
  } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

autoskillCmd.command("reject <id> [reason]").description("Reject a candidate skill").action(async (id: string, reason?: string) => {
  const client = getClient();
  try {
    const r = await client.rejectAutoskillCandidate(id, reason);
    console.log(`${r.status}: ${r.message}`);
  } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

autoskillCmd.command("patterns").description("List detected patterns").action(async () => {
  const client = getClient();
  try {
    const d = await client.getAutoskillPatterns();
    if (d.patterns.length === 0) { console.log("No patterns detected."); return; }
    console.log(`Patterns (${d.total}):`);
    console.log("\u2500".repeat(60));
    for (const p of d.patterns) {
      console.log(`  ${p.id.substring(0, 8)}...  [${p.status}]  ${p.task_count} tasks`);
      console.log(`             ${(p.pattern_description ?? "No description").slice(0, 60)}`);
    }
  } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

// ── facts ──────────────────────────────────────────────────────────────────
program
  .command("facts [query]")
  .description("List or search facts")
  .action(async (searchQuery?: string) => {
    const client = getClient();
    try {
      const d = await client.getFacts(searchQuery ? { q: searchQuery } : undefined);
      for (const f of d.facts) console.log(`  ${f.subject} ${f.predicate} ${f.object} (${Number(f.confidence).toFixed(2)})`);
      if (d.facts.length === 0) console.log("No facts found.");
    } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
  });

// ── memory core ────────────────────────────────────────────────────────────
const memoryCmd = program.command("memory").description("Memory management");
const coreCmd = memoryCmd.command("core").description("Core memory");

coreCmd.action(async () => {
  const client = getClient();
  try {
    const d = await client.getCoreMemoryItems();
    if (d.items.length === 0) { console.log("No core memory items."); return; }
    for (const i of d.items) console.log(`  ${i.key.padEnd(20)} ${i.value.padEnd(30)} [${i.category}]`);
  } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

coreCmd.command("set <key> <value>").option("-c, --category <cat>", "Category", "preference").action(async (key: string, value: string, opts: { category: string }) => {
  const client = getClient();
  try { await client.setCoreMemoryItem(key, value, opts.category); console.log(`Set: ${key} = ${value}`); } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

coreCmd.command("delete <key>").action(async (key: string) => {
  const client = getClient();
  try { await client.deleteCoreMemoryItem(key); console.log(`Deleted: ${key}`); } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

// ── projects ───────────────────────────────────────────────────────────────
const projCmd = program.command("projects").description("Project management");

projCmd.action(async () => {
  const client = getClient();
  try {
    const d = await client.getProjectsList();
    if (d.projects.length === 0) { console.log("No projects."); return; }
    for (const p of d.projects) console.log(`  ${p.slug.padEnd(20)} ${p.name.padEnd(20)} ${p.memory_scope}`);
  } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

projCmd.command("create <name>").option("-s, --slug <slug>", "Project slug").option("-d, --description <desc>", "Description").action(async (name: string, opts: { slug?: string; description?: string }) => {
  const client = getClient();
  const slug = opts.slug ?? name.toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
  try { await client.createProject({ name, slug, description: opts.description }); console.log(`Created: ${slug}`); } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : String(err)}`); throw err instanceof Error ? err : new Error(String(err)); }
});

// ── schedule ───────────────────────────────────────────────────────────────
const schedCmd = program.command("schedule").description("Manage recurring scheduled tasks");

schedCmd
  .command("list")
  .description("List all schedules")
  .action(async () => {
    const client = getClient();
    try {
      const d = await client.listSchedules();
      if (d.schedules.length === 0) {
        console.log("No schedules.");
        return;
      }
      console.log("Schedules");
      console.log("\u2500".repeat(80));
      for (const s of d.schedules) {
        const flag = s.enabled ? "ON " : "OFF";
        const next = s.next_run_at ? new Date(s.next_run_at).toLocaleString() : "-";
        console.log(`  ${flag}  ${s.id.substring(0, 8)}...  ${s.name.padEnd(28)} ${s.cron.padEnd(16)} next: ${next}`);
      }
      console.log("\u2500".repeat(80));
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

schedCmd
  .command("show <id>")
  .description("Show schedule detail with recent runs")
  .action(async (id: string) => {
    const client = getClient();
    try {
      const d = await client.getSchedule(id);
      const s = d.schedule;
      console.log(`Name: ${s.name}`);
      console.log(`Cron: ${s.cron}  Timezone: ${s.timezone}`);
      console.log(`Enabled: ${s.enabled}  Run count: ${s.run_count}`);
      console.log(`Next run: ${s.next_run_at ?? "-"}`);
      console.log(`Last run: ${s.last_run_at ?? "-"}`);
      if (s.description) console.log(`\nDescription: ${s.description}`);
      console.log(`\nPrompt:\n  ${s.prompt}`);
      console.log(`\nRecent runs (${d.recent_runs.length}):`);
      for (const r of d.recent_runs) {
        console.log(`  ${r.id.substring(0, 8)}...  ${r.status.padEnd(12)} ${new Date(r.created_at).toLocaleString()}`);
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

schedCmd
  .command("create")
  .description("Create a new schedule")
  .requiredOption("--name <name>", "Schedule name")
  .requiredOption("--cron <cron>", "Cron expression (5-field POSIX)")
  .requiredOption("--prompt <prompt>", "Prompt to fire on each run")
  .option("--description <desc>", "Description")
  .option("--timezone <tz>", "IANA timezone (default America/Los_Angeles)")
  .option("--assistant <id>", "Assistant UUID")
  .option("--project <id>", "Project UUID")
  .action(async (opts: { name: string; cron: string; prompt: string; description?: string; timezone?: string; assistant?: string; project?: string }) => {
    const client = getClient();
    try {
      const result = await client.createSchedule({
        name: opts.name,
        cron: opts.cron,
        prompt: opts.prompt,
        description: opts.description,
        timezone: opts.timezone,
        assistant_id: opts.assistant,
        project_id: opts.project,
      });
      console.log(`Created schedule ${result.id}`);
      console.log(`Next run: ${result.next_run_at}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

schedCmd
  .command("enable <id>")
  .description("Enable a schedule")
  .action(async (id: string) => {
    const client = getClient();
    try {
      await client.enableSchedule(id);
      console.log(`Enabled: ${id}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

schedCmd
  .command("disable <id>")
  .description("Disable a schedule (stops fires until re-enabled)")
  .action(async (id: string) => {
    const client = getClient();
    try {
      await client.disableSchedule(id);
      console.log(`Disabled: ${id}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

schedCmd
  .command("run-now <id>")
  .description("Trigger a schedule immediately")
  .action(async (id: string) => {
    const client = getClient();
    try {
      const r = await client.runScheduleNow(id);
      console.log(`Triggered. Task: ${r.task_id}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

schedCmd
  .command("delete <id>")
  .description("Delete a schedule (task history preserved)")
  .option("--yes", "Skip confirmation prompt")
  .action(async (id: string, opts: { yes?: boolean }) => {
    const client = getClient();
    try {
      if (!opts.yes) {
        const answer = await prompt(`Delete schedule '${id}'? [y/N]: `);
        if (answer.toLowerCase() !== "y" && answer.toLowerCase() !== "yes") {
          console.log("Cancelled.");
          return;
        }
      }
      await client.deleteSchedule(id);
      console.log(`Deleted: ${id}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

// ── mcp ────────────────────────────────────────────────────────────────────
const mcpCmd = program.command("mcp").description("MCP server registry");

mcpCmd
  .command("list")
  .description("List MCP servers")
  .option("--category <cat>", "Filter by category")
  .option("--enabled", "Show only enabled servers")
  .action(async (opts: { category?: string; enabled?: boolean }) => {
    const client = getClient();
    try {
      const data = await client.listMcpServers(opts.category, opts.enabled ? true : undefined);
      if (data.servers.length === 0) { console.log("No MCP servers."); return; }
      console.log("MCP Servers");
      console.log("\u2500".repeat(80));
      for (const s of data.servers) {
        const badge = s.enabled ? " ON" : "OFF";
        console.log(`  ${badge}  ${s.name.padEnd(30)} ${s.category.padEnd(15)} ${s.install_command.slice(0, 50)}`);
      }
      console.log("\u2500".repeat(80));
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

mcpCmd
  .command("enable <id>")
  .description("Enable an MCP server")
  .action(async (id: string) => {
    const client = getClient();
    try {
      const data = await client.enableMcpServer(id);
      console.log(`Enabled: ${(data as Record<string, string>).name ?? id}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

mcpCmd
  .command("disable <id>")
  .description("Disable an MCP server")
  .action(async (id: string) => {
    const client = getClient();
    try {
      const data = await client.disableMcpServer(id);
      console.log(`Disabled: ${(data as Record<string, string>).name ?? id}`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      throw new Error("Command failed");
    }
  });

}
