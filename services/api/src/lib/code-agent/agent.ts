/**
 * Code: an embedded agentic coding assistant, modeled on Claude Code and
 * OpenAI Codex. The agent works a gather-context -> act -> verify loop: it
 * reads files, writes code, and runs commands inside a session workspace
 * (a folder under the shared /workspace volume), recording every step into
 * code_sessions.messages so the UI can show exactly what it did.
 *
 * Turns run in-process, fire-and-forget (the Headhunter/Deep Research
 * pattern); the page polls the session row. One turn at a time per session.
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile, readdir, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { query } from "../db.js";
import { chatCompletion } from "../llm.js";
import { logEvent } from "../observability/logger.js";
import { lineDiff } from "./diff.js";

const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";
const COMMAND_TIMEOUT_MS = 90_000;
const OUTPUT_CAP = 12_000;      // chars of tool output fed back to the model
const FILE_READ_CAP = 24_000;

export function sessionDirFor(workspace: string): string {
  const abs = resolve(WORKSPACE_DIR, workspace);
  if (abs !== WORKSPACE_DIR && !abs.startsWith(WORKSPACE_DIR + "/")) {
    throw new Error("workspace must stay inside /workspace");
  }
  return abs;
}

// Resolve a tool-supplied path inside the session dir, rejecting traversal.
function safePath(sessionDir: string, p: string): string {
  const abs = resolve(sessionDir, p ?? ".");
  if (abs !== sessionDir && !abs.startsWith(sessionDir + "/")) {
    throw new Error("path must stay inside the session workspace");
  }
  return abs;
}

const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n... [truncated ${s.length - n} chars]` : s);

interface Entry { role: string; content: string; tool?: string; detail?: string; at: string }

async function appendEntry(sessionId: string, entry: Entry): Promise<void> {
  await query(
    "UPDATE code_sessions SET messages = messages || $2::jsonb, updated_at = NOW() WHERE id = $1",
    [sessionId, JSON.stringify([entry])],
  );
}

const TOOLS = [
  {
    type: "function" as const,
    function: {
      name: "list_files",
      description: "List files and directories at a path inside the workspace (non-recursive). Directories end with /.",
      parameters: { type: "object", properties: { path: { type: "string", description: "Relative path, default '.'" } } },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "read_file",
      description: "Read a file's contents from the workspace.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "write_file",
      description: "Write (create or fully overwrite) a file in the workspace. Parent directories are created.",
      parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "edit_file",
      description: "Surgically edit an existing file by replacing an exact string. old_string must match the file EXACTLY ONCE (copy it verbatim from read_file, including whitespace); include enough surrounding context to make it unique. Prefer this over write_file for changes to existing files.",
      parameters: { type: "object", properties: { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } }, required: ["path", "old_string", "new_string"] },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "run_command",
      description: "Run a shell command in the workspace (sh -c, 90s timeout). node, npm, and git are available. Use it to install deps, run code, and run tests to VERIFY your work.",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
  },
];

const SYSTEM_PROMPT = (workspace: string) =>
  `You are Code, SandCastles' agentic coding assistant (in the spirit of Claude Code / Codex). You work inside the workspace folder "${workspace}" using your tools. All tool paths are RELATIVE TO THAT FOLDER: use "fizzbuzz.js" or "src/app.js", never prefix paths with the workspace name. ` +
  "Work a loop: gather context (list/read files) before acting, make the change, then VERIFY by running the code or tests with run_command and fix what breaks. " +
  "Prefer edit_file for changes to existing files (surgical, reviewable); use write_file only for new files or full rewrites. " +
  "Environment: node, npm, and git are available. Keep files small and focused. Never invent file contents you have not read. " +
  "When you are done, reply with a short plain-language summary of what you did, what you verified, and how to run it. Use markdown.";

function summarize(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "list_files": return `Listed ${String(args.path ?? ".")}`;
    case "read_file": return `Read ${String(args.path)}`;
    case "write_file": return `Wrote ${String(args.path)} (${String(args.content ?? "").length} chars)`;
    case "edit_file": return `Edited ${String(args.path)}`;
    case "run_command": return `Ran: ${String(args.command).slice(0, 120)}`;
    default: return name;
  }
}

// Checkpoint capture (Claude Code style): before a write, save the file's
// previous state so the change can be rewound. NULL prev_content = the file
// is new, so rewinding deletes it.
const CHECKPOINT_CONTENT_CAP = 512 * 1024;

/**
 * Low-level checkpoint insert, also used by the file routes (UI save/delete/
 * upload) so every workspace change is rewindable no matter who made it.
 */
export async function recordCheckpoint(sessionId: string, relPath: string, prevContent: string | null, label: string): Promise<void> {
  await query(
    "INSERT INTO code_checkpoints (session_id, file_path, prev_content, label) VALUES ($1, $2, $3, $4)",
    [sessionId, relPath, prevContent === null ? null : prevContent.slice(0, CHECKPOINT_CONTENT_CAP), label],
  ).catch(() => { /* checkpointing must never block the change itself */ });
}

async function captureCheckpoint(sessionId: string, sessionDir: string, relPath: string): Promise<void> {
  const abs = safePath(sessionDir, relPath);
  let prev: string | null = null;
  try {
    prev = await readFile(abs, "utf-8");
  } catch { /* new file */ }
  await recordCheckpoint(sessionId, relPath, prev, `${prev === null ? "Created" : "Edited"} ${relPath}`);
}

async function runTool(sessionId: string, sessionDir: string, name: string, args: Record<string, unknown>): Promise<string> {
  switch (name) {
    case "list_files": {
      const dir = safePath(sessionDir, String(args.path ?? "."));
      const items = await readdir(dir, { withFileTypes: true });
      if (items.length === 0) return "(empty directory)";
      const rows = await Promise.all(items.map(async (it) => {
        if (it.isDirectory()) return `${it.name}/`;
        const size = (await stat(join(dir, it.name)).catch(() => null))?.size ?? 0;
        return `${it.name} (${size} bytes)`;
      }));
      return rows.sort().join("\n");
    }
    case "read_file": {
      const content = await readFile(safePath(sessionDir, String(args.path)), "utf-8");
      return cap(content, FILE_READ_CAP);
    }
    case "write_file": {
      const relPath = String(args.path);
      const abs = safePath(sessionDir, relPath);
      let prev: string | null = null;
      try { prev = await readFile(abs, "utf-8"); } catch { /* new file */ }
      await captureCheckpoint(sessionId, sessionDir, relPath);
      await mkdir(dirname(abs), { recursive: true });
      const content = String(args.content ?? "");
      await writeFile(abs, content, "utf-8");
      return `Wrote ${relPath}\n${cap(lineDiff(prev, content), 4000)}`;
    }
    case "edit_file": {
      const relPath = String(args.path);
      const oldString = String(args.old_string ?? "");
      const newString = String(args.new_string ?? "");
      if (!oldString) return "Error: old_string is required and cannot be empty.";
      const abs = safePath(sessionDir, relPath);
      const current = await readFile(abs, "utf-8");
      const occurrences = current.split(oldString).length - 1;
      if (occurrences === 0) return `Error: old_string was not found in ${relPath}. Read the file and copy the exact text, including whitespace.`;
      if (occurrences > 1) return `Error: old_string appears ${occurrences} times in ${relPath}. Include more surrounding context so it matches exactly once.`;
      await captureCheckpoint(sessionId, sessionDir, relPath);
      const updated = current.replace(oldString, newString);
      await writeFile(abs, updated, "utf-8");
      return `Edited ${relPath}\n${cap(lineDiff(current, updated), 4000)}`;
    }
    case "run_command": {
      const command = String(args.command ?? "").trim();
      if (!command) return "No command given.";
      return await new Promise<string>((resolvePromise) => {
        execFile("/bin/sh", ["-c", command], { cwd: sessionDir, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
          const code = err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number"
            ? (err as unknown as { code: number }).code
            : err ? 1 : 0;
          const timedOut = Boolean(err && (err as unknown as { killed?: boolean }).killed);
          const out = [
            `exit code: ${code}${timedOut ? " (timed out)" : ""}`,
            stdout ? `stdout:\n${stdout}` : "",
            stderr ? `stderr:\n${stderr}` : "",
          ].filter(Boolean).join("\n");
          resolvePromise(cap(out, OUTPUT_CAP));
        });
      });
    }
    default:
      return `Unknown tool ${name}`;
  }
}

/** Run one agent turn for a session. Fire-and-forget; updates the row live. */
export async function runTurn(sessionId: string, userMessage: string): Promise<void> {
  try {
    const s = await query<{ workspace: string; messages: Entry[]; model: string | null }>(
      "SELECT workspace, messages, model FROM code_sessions WHERE id = $1",
      [sessionId],
    );
    if (s.rows.length === 0) return;
    const { workspace, messages, model } = s.rows[0];
    const sessionDir = sessionDirFor(workspace);
    await mkdir(sessionDir, { recursive: true });

    // SAND.md, two layers (the CLAUDE.md idea): the global soul gives the
    // agent the system's personality; a per-workspace SAND.md carries this
    // project's own conventions and instructions.
    const { readSandMd } = await import("../prompt/sand-md.js");
    const soul = await readSandMd();
    const projectSand = await readFile(join(sessionDir, "SAND.md"), "utf-8").catch(() => "");
    const sandBlocks =
      (soul.trim() ? `\n\nSAND.md (system identity - follow its personality and rules):\n${soul.trim().slice(0, 4000)}` : "") +
      (projectSand.trim() ? `\n\nWorkspace SAND.md (this project's conventions - follow strictly):\n${projectSand.trim().slice(0, 4000)}` : "");

    await appendEntry(sessionId, { role: "user", content: userMessage, at: new Date().toISOString() });

    // Conversation context: prior user/assistant exchanges (tool steps are
    // UI detail, not context - the model re-reads files it needs).
    const history = (messages ?? [])
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(-12)
      .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

    const resp = await chatCompletion(
      [
        { role: "system", content: SYSTEM_PROMPT(workspace) + sandBlocks },
        ...history,
        { role: "user", content: userMessage },
      ],
      model ?? undefined,
      {
        temperature: 0.3,
        maxTokens: 4000,
        costContext: "code-agent",
        tools: TOOLS,
        onToolCall: async (name, args) => {
          const started = Date.now();
          let result: string;
          try {
            result = await runTool(sessionId, sessionDir, name, args);
          } catch (e) {
            result = `Error: ${e instanceof Error ? e.message : String(e)}`;
          }
          await appendEntry(sessionId, {
            role: "step",
            tool: name,
            content: summarize(name, args),
            // write_file/edit_file results carry a line diff; the UI colors it.
            detail: cap(result, 6000) + `\n(${Date.now() - started}ms)`,
            at: new Date().toISOString(),
          }).catch(() => {});
          return result;
        },
      },
    );

    await appendEntry(sessionId, { role: "assistant", content: resp.content || "(no reply)", at: new Date().toISOString() });
    await query("UPDATE code_sessions SET status = 'idle', error = NULL, updated_at = NOW() WHERE id = $1", [sessionId]);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logEvent("error", "code-agent", `turn failed for ${sessionId}: ${msg}`);
    await appendEntry(sessionId, { role: "assistant", content: `Something went wrong: ${msg}`, at: new Date().toISOString() }).catch(() => {});
    await query("UPDATE code_sessions SET status = 'error', error = $2, updated_at = NOW() WHERE id = $1", [sessionId, msg]).catch(() => {});
  }
}

/**
 * Rewind a session to BEFORE the given checkpoint (Claude Code's /rewind).
 * Applies every captured change at or after the target, newest first:
 * prev_content restored, or the file deleted when it did not exist yet.
 * The consumed checkpoint rows are removed and a step entry is logged.
 */
export async function rewindToCheckpoint(sessionId: string, checkpointId: string): Promise<{ restored: number; label: string }> {
  const target = await query<{ created_at: string; label: string }>(
    "SELECT created_at, label FROM code_checkpoints WHERE id = $1 AND session_id = $2",
    [checkpointId, sessionId],
  );
  if (target.rows.length === 0) throw new Error("checkpoint not found");

  const s = await query<{ workspace: string; status: string }>(
    "SELECT workspace, status FROM code_sessions WHERE id = $1", [sessionId],
  );
  if (s.rows.length === 0) throw new Error("session not found");
  if (s.rows[0].status === "running") throw new Error("The agent is working; wait for it to finish before rewinding.");
  const sessionDir = sessionDirFor(s.rows[0].workspace);

  const toUndo = await query<{ id: string; file_path: string; prev_content: string | null }>(
    `SELECT id, file_path, prev_content FROM code_checkpoints
      WHERE session_id = $1 AND created_at >= $2
      ORDER BY created_at DESC, id DESC`,
    [sessionId, target.rows[0].created_at],
  );

  let restored = 0;
  for (const cp of toUndo.rows) {
    try {
      const abs = safePath(sessionDir, cp.file_path);
      if (cp.prev_content === null) {
        await unlink(abs).catch(() => { /* already gone */ });
      } else {
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, cp.prev_content, "utf-8");
      }
      restored++;
    } catch { /* skip unrewindable entries, keep going */ }
    await query("DELETE FROM code_checkpoints WHERE id = $1", [cp.id]).catch(() => {});
  }

  const label = target.rows[0].label;
  await appendEntry(sessionId, {
    role: "step", tool: "rewind",
    content: `Rewound ${restored} change${restored === 1 ? "" : "s"}: back to before "${label}"`,
    at: new Date().toISOString(),
  }).catch(() => {});
  return { restored, label };
}
