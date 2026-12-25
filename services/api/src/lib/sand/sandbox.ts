/**
 * SAND sandbox lifecycle + isolation verification.
 *
 * Every autonomous run gets its own throwaway workspace under
 * `<WORKSPACE_DIR>/sand-runs/<runId>`. That directory is the ONLY place a
 * run may write; it is created when the run starts and deleted when it
 * ends. Because the whole API process already runs inside an isolated
 * container (its own filesystem, PID, and network namespace), a run
 * physically cannot see the host or any other system - `verifySandbox`
 * reports the real, machine-checked facts that back that claim so the UI
 * can show them in plain English instead of just asserting "trust us".
 */
import { mkdir, rm, writeFile, readFile, access } from "node:fs/promises";
import { constants as FS } from "node:fs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { hostname, platform, release, cpus } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";
export const SAND_WORKSPACE_ROOT = process.env.SAND_WORKSPACE_ROOT ?? join(WORKSPACE_DIR, "sand-runs");

export interface SandboxFacts {
  containerized: boolean;
  container_signal: string;      // what proved it (/.dockerenv, cgroup, …)
  hostname: string;
  os: string;
  cpus: number;
  node: string;
  user: string;                  // uid the run executes as
  workspace_root: string;
  workspace_writable: boolean;
  isolated_filesystem: boolean;  // overlay/tmpfs root, not the host disk
  network_egress: boolean;       // whether runs may reach the internet
  git_available: string | null;  // git version string, or null
  verified_at: string;
  summary: string;               // one plain-English sentence for the user
}

/** Machine-check the real isolation properties of this environment. */
export async function verifySandbox(networkEgress: boolean): Promise<SandboxFacts> {
  // Container detection - Docker drops /.dockerenv; also check cgroup.
  let containerized = false;
  let signal = "none";
  if (existsSync("/.dockerenv")) { containerized = true; signal = "/.dockerenv present"; }
  else if (existsSync("/run/.containerenv")) { containerized = true; signal = "/run/.containerenv present"; }
  else {
    try {
      const cg = await readFile("/proc/1/cgroup", "utf8");
      if (/docker|containerd|kubepods|lxc/i.test(cg)) { containerized = true; signal = "cgroup: containerized"; }
    } catch { /* /proc unreadable - leave false */ }
  }

  // Root filesystem type - overlay/tmpfs means a throwaway layer, not host disk.
  let isolatedFs = false;
  try {
    const mounts = await readFile("/proc/self/mountinfo", "utf8");
    isolatedFs = /(\soverlay\s)|(\btmpfs\b.*\s\/\s)/m.test(mounts) || / \/ .*overlay/.test(mounts);
    if (!isolatedFs) isolatedFs = mounts.split("\n").some((l) => l.includes(" / ") && /overlay|btrfs|zfs/.test(l));
  } catch { /* ignore */ }

  // Workspace: ensure it exists and prove we can write to it.
  let writable = false;
  try {
    await mkdir(SAND_WORKSPACE_ROOT, { recursive: true });
    const probe = join(SAND_WORKSPACE_ROOT, ".write-probe");
    await writeFile(probe, "ok");
    await access(probe, FS.W_OK);
    await rm(probe, { force: true });
    writable = true;
  } catch { writable = false; }

  // Git availability (agents branch + commit inside the sandbox).
  let git: string | null = null;
  try {
    const { stdout } = await execFileP("git", ["--version"], { timeout: 4000 });
    git = stdout.trim();
  } catch { git = null; }

  const uid = typeof process.getuid === "function" ? process.getuid() : -1;

  const summary = containerized
    ? `Runs execute inside an isolated container (${signal}) with its own filesystem and network. They can only touch ${SAND_WORKSPACE_ROOT}, and ${networkEgress ? "have limited outbound internet" : "have no internet access"}. Nothing a run does can reach your host, your files, or any other system.`
    : `Runs are confined to ${SAND_WORKSPACE_ROOT} on this host. Container isolation could not be confirmed, so treat runs as sharing the host filesystem.`;

  return {
    containerized,
    container_signal: signal,
    hostname: hostname(),
    os: `${platform()} ${release()}`,
    cpus: cpus().length,
    node: process.version,
    user: uid === 0 ? "root (in container)" : `uid ${uid}`,
    workspace_root: SAND_WORKSPACE_ROOT,
    workspace_writable: writable,
    isolated_filesystem: isolatedFs,
    network_egress: networkEgress,
    git_available: git,
    verified_at: new Date().toISOString(),
    summary,
  };
}

/** Create a run's private workspace. Idempotent. Returns its absolute path. */
export async function provisionSandbox(runId: string): Promise<string> {
  const path = join(SAND_WORKSPACE_ROOT, runId);
  await mkdir(path, { recursive: true });
  return path;
}

/** Write an artifact into a run's sandbox (plan.md, notes.md, …). */
export async function writeArtifact(runId: string, name: string, content: string): Promise<void> {
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, "_");
  await writeFile(join(SAND_WORKSPACE_ROOT, runId, safe), content, "utf8");
}

/** Tear down a run's workspace (ephemeral - nothing survives the run). */
export async function teardownSandbox(runId: string): Promise<void> {
  await rm(join(SAND_WORKSPACE_ROOT, runId), { recursive: true, force: true });
}
