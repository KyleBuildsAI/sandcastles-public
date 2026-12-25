import { PassThrough, type Duplex } from "node:stream";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import docker from "../docker.js";
import { config } from "../config/env.js";
import { cliCommand, parseCliEvent, type CliResult, type CliWorker } from "./job-policy.js";
import { createVoiceJobGuard } from "./job-guard.js";

interface RunOptions {
  id: string; worker: CliWorker; directory: string; prompt: string; budget: number;
  timeoutSeconds?: number;
  onLine: (stream: "stdout" | "stderr" | "system", line: string) => Promise<void>;
}

/** Each official CLI gets only this job directory and its own persistent
 * normal-login volume. No Docker socket, source-project mount or API env. */
export async function runVoiceCli(options: RunOptions): Promise<{
  result: CliResult; timedOut: boolean; exitCode: number; invoked: boolean; blocked?: string;
}> {
  const permitted = createVoiceJobGuard(options.id);
  await permitted(true);
  const info = await docker.getContainer(process.env.HOSTNAME ?? "").inspect();
  const mount = info.Mounts.find(m => m.Destination === config.WORKSPACE_DIR);
  if (!mount) throw new Error("Workspace mount not found");
  const rel = relative(config.WORKSPACE_DIR, options.directory);
  if (!rel.startsWith("voice-jobs/") || rel.includes("..")) throw new Error("Invalid job workspace");
  const source = join(mount.Source, rel);
  const volume = options.worker === "codex" ? config.SANDY_CODEX_AUTH_VOLUME : config.SANDY_CLAUDE_AUTH_VOLUME;
  if (!volume) throw new Error("CLI authentication volume is not configured");
  // Do not silently create an empty auth volume when an operator mistypes it.
  await docker.getVolume(volume).inspect();
  const command = cliCommand(options.worker, options.budget);
  if (options.worker === "codex") command.pop(); // Replace stdin marker with a separate prompt argument.
  command.push("--",
    "Work only in this isolated project snapshot. Do not delete files, push, deploy, contact external services, " +
    "change machine settings, read login credentials, or start other agents. If the task needs those actions, stop and explain. " +
    "Do not claim success without making the requested change. Finish with a factual one or two sentence spoken summary.\n\n" +
    options.prompt);
  const security = ["no-new-privileges"];
  if (options.worker === "codex") {
    // Bubblewrap implements Codex's workspace/network sandbox. Docker's
    // default AppArmor and seccomp profiles prevent nested namespaces.
    // Keep dropped capabilities, read-only root and all other seccomp rules.
    security.push("apparmor=unconfined",
      "seccomp=" + await readFile(new URL("../../../config/voice-worker-seccomp.json", import.meta.url), "utf8"));
  }
  const container = await docker.createContainer({
    name: "sandy-voice-" + options.id,
    Image: config.SANDY_VOICE_WORKER_IMAGE ?? "sandcastles-voice-worker:local",
    User: "1000:1000", WorkingDir: "/job", OpenStdin: false,
    AttachStdout: true, AttachStderr: true, Tty: false,
    // Positional arguments stay separate; neither prompt nor project names
    // are interpolated into a shell command.
    Entrypoint: ["/bin/sh", "-c", 'git init -q && exec "$@"', "voice-worker"],
    Cmd: command,
    Env: ["HOME=/home/node", "TERM=dumb", "NO_COLOR=1", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1"],
    Labels: { "sandcastles.component": "voice-cli-job", "sandcastles.job-id": options.id },
    HostConfig: {
      Binds: [source + ":/job:rw", volume + ":/home/node:rw"],
      ReadonlyRootfs: true, Tmpfs: { "/tmp": "rw,nosuid,nodev,size=128m,mode=1777" },
      CapDrop: ["ALL"], SecurityOpt: security, Init: true,
      Memory: 1024 * 1024 * 1024, NanoCpus: 1000000000, PidsLimit: 128,
      RestartPolicy: { Name: "no" },
    },
  });
  let timedOut = false, invoked = false, blocked: string | undefined, timer: NodeJS.Timeout | undefined,stopPoll:NodeJS.Timeout|undefined;
  let queued = Promise.resolve(), logError: unknown, bytes = 0, lines = 0;
  const result: CliResult = { text: "", cost: null, usage: {}, failed: false };
  let stream: Duplex | undefined;
  try {
  const attached = await container.attach({ stream: true, stdout: true, stderr: true }) as Duplex;
  stream = attached;
  function consume(kind: "stdout" | "stderr"): PassThrough {
    const out = new PassThrough();
    let pending = "";
    const line = (text: string) => {
      if (kind === "stdout") parseCliEvent(options.worker, text, result);
      // Capture a bounded job log; still parse all final usage events.
      if (bytes >= 1024 * 1024 || lines++ >= 2000) return;
      bytes += Buffer.byteLength(text);
      queued = queued.then(() => options.onLine(kind, text)).catch(error => { logError = error; });
    };
    out.setEncoding("utf8");
    out.on("data", (part: string) => {
      pending += part;
      let pos: number;
      while ((pos = pending.indexOf("\n")) >= 0) {
        line(pending.slice(0, pos)); pending = pending.slice(pos + 1);
      }
      if (pending.length > 1024 * 1024) { line(pending.slice(0,8000)); pending = ""; }
    });
    out.on("end", () => { if (pending) line(pending); });
    return out;
  }
  const stdout = consume("stdout"), stderr = consume("stderr");
  docker.modem.demuxStream(attached, stdout, stderr);
  let streamError: unknown;
  const drained = new Promise<void>((resolve) => {
    const finish = () => { stdout.end(); stderr.end(); resolve(); };
    attached.on("end", finish);
    attached.on("close", finish);
    attached.on("error", error => { streamError = error; resolve(); });
  });
    await permitted(true);
    await container.start();
    invoked = true;
    let checking=false;
    stopPoll=setInterval(()=>{
      if(checking)return;
      checking=true;
      const check = blocked ? Promise.reject(new Error(blocked)) : permitted();
      void check.catch(error=>{
        blocked=error instanceof Error?error.message:"Job permissions could not be verified.";
        // Retry termination on subsequent polls if Docker is temporarily unavailable.
        void container.kill().catch(()=>container.remove({force:true}).catch(()=>{}));
      }).finally(()=>{checking=false;});
    },2000);
    timer = setTimeout(() => { timedOut = true; void container.kill().catch(() => {}); },
      (options.timeoutSeconds ?? config.SANDY_VOICE_JOB_TIMEOUT_SECONDS ?? 1800) * 1000);
    const state = await container.wait();
    await Promise.race([drained, new Promise<void>(resolve => {
      const drainTimeout = setTimeout(resolve, 1000);
      drained.then(() => { clearTimeout(drainTimeout); resolve(); });
    })]);
    await queued;
    if (logError || streamError) throw new Error("Job output capture failed");
    return { result, timedOut, exitCode: state.StatusCode, invoked, ...(blocked ? {blocked} : {}) };
  } finally {
    if (timer) clearTimeout(timer);
    if(stopPoll)clearInterval(stopPoll);
    stream?.destroy();
    await container.remove({ force: true }).catch(() => {});
  }
}


const loginCache = new Map<CliWorker, { ready: boolean | null; until: number }>();
export async function cliIsLoggedIn(worker: CliWorker, strict = false): Promise<boolean> {
  const cached = loginCache.get(worker);
  if (cached && cached.until > Date.now()) {
    if (cached.ready === null && strict) throw new Error("CLI authentication status unavailable");
    return cached.ready === true;
  }
  const volume = worker === "codex" ? config.SANDY_CODEX_AUTH_VOLUME : config.SANDY_CLAUDE_AUTH_VOLUME;
  if (!volume) {
    if (strict) throw new Error("CLI authentication status unavailable");
    return false;
  }
  let ready: boolean | null = null;
  try {
    await docker.getVolume(volume).inspect();
    const container = await docker.createContainer({
      Image: config.SANDY_VOICE_WORKER_IMAGE ?? "sandcastles-voice-worker:local",
      User: "1000:1000", Env: ["HOME=/home/node", "NO_COLOR=1"],
      Cmd: worker === "codex" ? ["codex","login","status"] : ["claude","auth","status"],
      HostConfig: { Binds: [volume + ":/home/node:rw"], ReadonlyRootfs: true,
        Tmpfs: { "/tmp": "rw,nosuid,nodev,size=64m" }, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"] },
    });
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; void container.kill().catch(() => {}); }, 10000);
    try {
      await container.start();
      const state = await container.wait();
      ready = timedOut ? null : state.StatusCode === 0;
    } finally {
      clearTimeout(timeout);
      await container.remove({ force: true }).catch(() => {});
    }
  } catch { ready = null; }
  loginCache.set(worker, { ready, until: Date.now() + (ready ? 60000 : 5000) });
  if (ready === null && strict) throw new Error("CLI authentication status unavailable");
  return ready === true;
}
