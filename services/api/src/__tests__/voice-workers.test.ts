import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = await mkdtemp(join(tmpdir(), "voice-workers-"));
const projects = join(root, "projects"), workspace = join(root, "workspace");
await mkdir(projects); await mkdir(workspace);
mock.module("../lib/config/env.js", { namedExports: { config: { WORKSPACE_DIR: workspace } } });
mock.module("../lib/project-folders.js", { namedExports: { PROJECTS_DIR: projects } });
const { cliCommand, requiresJobConfirmation, selectCliWorker, parseCliEvent } = await import("../lib/voice/job-policy.js");
const { snapshotJobWorkspace, within, excludedJobFile } = await import("../lib/voice/job-workspace.js");

test("worker selection requires explicit Claude request or project configuration", () => {
  assert.equal(selectCliWorker("Add a README"), "codex");
  assert.equal(selectCliWorker("Use Claude to add a README"), "claude");
  assert.equal(selectCliWorker("Add a README", "claude"), "claude");
  assert.equal(selectCliWorker("Use Codex to add a README", "claude"), "codex");
  assert.equal(selectCliWorker("Do not use Claude", "claude"), "codex");
});

test("dangerous or uncertain jobs cannot bypass the missing confirmation flow", () => {
  for (const text of ["Delete the files", "git push origin main", "Deploy the application", "Wake the PC", "Buy credits"]) {
    assert.equal(requiresJobConfirmation(text, "low"), true, text);
  }
  assert.equal(requiresJobConfirmation("Add a README", "medium"), true);
  assert.equal(requiresJobConfirmation("Add a README", "high"), true);
  assert.equal(requiresJobConfirmation("Add a README", "low"), false);
});

test("rewriting a whole system asks first even when the model calls it low risk", () => {
  for (const text of ["Rewrite the whole voice pipeline tonight.", "Refactor the entire API.", "Overhaul all the dashboards.", "Do a full rewrite of Sandy."])
    assert.equal(requiresJobConfirmation(text, "low"), true, text);
  for (const text of ["Rewrite the README intro.", "Fix all the typos in the docs.", "Build me a tool that summarizes voice notes."])
    assert.equal(requiresJobConfirmation(text, "low"), false, text);
});

test("official CLI arguments keep approval and execution boundaries", () => {
  const codex = cliCommand("codex", 0);
  assert.equal(codex[0], "codex");
  assert.equal(codex[1], "exec");
  assert.ok(codex.includes("workspace-write"));
  assert.ok(codex.includes("sandbox_workspace_write.network_access=false"));
  assert.ok(codex.includes("--ignore-user-config"));
  const claude = cliCommand("claude", 0.25);
  assert.ok(claude.includes("-p"));
  assert.ok(claude.includes("stream-json"));
  assert.ok(claude.includes("--restricted"));
  assert.ok(claude.includes("--strict-mcp-config"));
  assert.equal(claude[claude.indexOf("--max-budget-usd") + 1], "0.250000");
  for (const args of [codex, claude]) {
    assert.ok(!args.some(arg => arg.includes("bypass") || arg.includes("skip-permissions")));
    assert.ok(!args.includes("tmux"));
  }
});

test("CLI usage parsing is finite, nonnegative and counts final totals once", () => {
  const initial = () => ({ text: "", cost: null as number | null, usage: {}, failed: false });
  let result = parseCliEvent("claude", JSON.stringify({ type: "result", subtype: "success", result: "Added the README.", total_cost_usd: 0.03, usage: { input_tokens: 100 } }), initial());
  assert.equal(result.cost, 0.03);
  assert.equal(result.text, "Added the README.");
  result = parseCliEvent("claude", JSON.stringify({ type: "result", total_cost_usd: 0.03 }), result);
  assert.equal(result.cost, 0.03);
  for (const cost of [-1, "0.1", null]) {
    assert.equal(parseCliEvent("claude", JSON.stringify({ type: "result", total_cost_usd: cost }), initial()).cost, null);
  }
  assert.equal(parseCliEvent("claude", JSON.stringify({ type: "result", subtype: "error_max_budget_usd", is_error: true }), initial()).failed, true);
  result = parseCliEvent("codex", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done." } }), initial());
  assert.equal(result.text, "Done.");
  assert.equal(parseCliEvent("codex", '{"type":"turn.failed"}', result).failed, true);
  assert.deepEqual(parseCliEvent("codex", "not json", initial()), initial());
});

test("snapshot copies current edits but omits credentials and rejects escaping paths", async t => {
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(projects, "demo");
  await mkdir(source);
  await writeFile(join(source, "README.md"), "uncommitted source content");
  await writeFile(join(source, ".env"), "private fixture");
  await writeFile(join(source, ".env.example"), "PUBLIC_EXAMPLE=");
  await mkdir(join(source, ".git"));
  await writeFile(join(source, ".git", "config"), "private remote fixture");
  const copy = await snapshotJobWorkspace("00000000-0000-0000-0000-000000000001", source);
  assert.equal(await readFile(join(copy, "README.md"), "utf8"), "uncommitted source content");
  await assert.rejects(readFile(join(copy, ".env")));
  await assert.rejects(readFile(join(copy, ".git", "config")));
  assert.equal(await readFile(join(copy, ".env.example"), "utf8"), "PUBLIC_EXAMPLE=");
  await writeFile(join(copy, "README.md"), "worker changed its snapshot");
  assert.equal(await readFile(join(source, "README.md"), "utf8"), "uncommitted source content");
  await assert.rejects(snapshotJobWorkspace("00000000-0000-0000-0000-000000000001", source), /EEXIST/);
  await assert.rejects(snapshotJobWorkspace("../escape", source), /identifier/);
  await assert.rejects(snapshotJobWorkspace("00000000-0000-0000-0000-000000000002", root), /inside/);
  await symlink(join(root, "outside"), join(source, "link"));
  await assert.rejects(snapshotJobWorkspace("00000000-0000-0000-0000-000000000003", source), /symlink/);
  const continued=await snapshotJobWorkspace("00000000-0000-0000-0000-000000000004",source,"00000000-0000-0000-0000-000000000001");
  assert.equal(await readFile(join(continued,"README.md"),"utf8"),"worker changed its snapshot");
  await writeFile(join(continued,"README.md"),"continued work");
  assert.equal(await readFile(join(copy,"README.md"),"utf8"),"worker changed its snapshot");
  await assert.rejects(snapshotJobWorkspace("00000000-0000-0000-0000-000000000005",source,"../escape"),/identifier/);
  assert.equal(within(projects, projects + "-escape"), false);
  assert.equal(excludedJobFile("credentials.json"), true);
});
