/**
 * Docker memory usage for the Home dashboard.
 *
 * This stack runs Docker nested inside an LXC container, where
 * cgroup memory accounting is NOT delegated to the daemon or to individual
 * containers: `docker stats` and per-container `memory.current` both read 0,
 * and the API container (its own cgroup namespace) cannot see siblings. The
 * ONE reliable signal is the AGGREGATE docker cgroup at
 * /sys/fs/cgroup/docker/memory.current on the lxc host (~520 MiB).
 *
 * The API can't read that path directly, so we read it through the Docker
 * socket we already hold: a short-lived, network-less helper container with the
 * host cgroup bind-mounted read-only just `cat`s the file. Result is cached so
 * the helper runs at most every CACHE_MS, not on every Home poll. If anything
 * fails we degrade to available:false rather than showing a fake number.
 */
import { Writable } from "node:stream";
import docker from "./docker.js";

export interface DockerContainerInfo {
  name: string;
  image: string;
  state: string;
  // Instantaneous CPU usage, 0-100 * online_cpus (Docker's own %), or null when
  // the per-container stats read failed. Unlike memory, per-container CPU IS
  // readable in this nested libvirt-lxc env (verified via `docker stats`).
  cpu_pct: number | null;
}

export interface DockerMemoryStats {
  available: boolean;
  total_used_bytes: number; // aggregate docker cgroup memory.current
  count: number;
  containers: DockerContainerInfo[];
  source: "cgroup" | "unavailable";
  sampled_at: string;
}

const HELPER_IMAGE = "node:22-alpine"; // the API's own base image - always present
const CGROUP_PATH = "/hostcg/docker/memory.current";

// Read the aggregate docker cgroup memory via a throwaway, network-less helper
// container with the host cgroup mounted read-only. Tty:true keeps the output
// stream un-multiplexed so we can parse it directly.
async function readDockerCgroupMemory(): Promise<number | null> {
  const chunks: Buffer[] = [];
  const collector = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  try {
    await docker.run(HELPER_IMAGE, ["cat", CGROUP_PATH], collector, {
      Tty: true,
      HostConfig: {
        Binds: ["/sys/fs/cgroup:/hostcg:ro"],
        NetworkMode: "none",
        AutoRemove: true,
      },
    });
    const digits = Buffer.concat(chunks).toString("utf8").replace(/\D/g, "");
    const n = parseInt(digits, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

// dockerode's `stats({ stream: false })` still resolves to a single-payload
// Readable (isStream is hardcoded true in its dial), so normalize the three
// shapes we might see: an already-parsed object, a Buffer/string, or a stream
// that emits one JSON frame then ends.
interface DockerStatSample {
  cpu_stats?: { cpu_usage?: { total_usage?: number; percpu_usage?: number[] }; system_cpu_usage?: number; online_cpus?: number };
  precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
}

function safeJson(text: string): DockerStatSample | null {
  try {
    return JSON.parse(text.trim()) as DockerStatSample;
  } catch {
    return null;
  }
}

async function normalizeStats(raw: unknown): Promise<DockerStatSample | null> {
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) return safeJson(raw.toString("utf8"));
  if (typeof raw === "string") return safeJson(raw);
  if (typeof raw === "object" && "cpu_stats" in (raw as Record<string, unknown>)) {
    return raw as DockerStatSample;
  }
  // Readable stream - collect the single frame.
  if (typeof (raw as { on?: unknown }).on === "function" || Symbol.asyncIterator in (raw as object)) {
    const chunks: Buffer[] = [];
    for await (const chunk of raw as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk));
    return safeJson(Buffer.concat(chunks).toString("utf8"));
  }
  return null;
}

// Docker's own CPU% math: fraction of system CPU time this container consumed
// between the current and previous sample, scaled by online CPU count.
function computeCpuPct(s: DockerStatSample): number | null {
  const curTotal = s.cpu_stats?.cpu_usage?.total_usage;
  const preTotal = s.precpu_stats?.cpu_usage?.total_usage;
  const curSys = s.cpu_stats?.system_cpu_usage;
  const preSys = s.precpu_stats?.system_cpu_usage;
  if ([curTotal, preTotal, curSys, preSys].some((v) => typeof v !== "number")) return null;
  // A zero baseline means there was no prior sample to diff against; the delta
  // would be usage-since-container-start (a bogus, often >100% number), so bail.
  if (!preTotal || !preSys) return null;
  const cpuDelta = (curTotal as number) - preTotal;
  const sysDelta = (curSys as number) - preSys;
  if (sysDelta <= 0 || cpuDelta < 0) return 0;
  const online = s.cpu_stats?.online_cpus || s.cpu_stats?.cpu_usage?.percpu_usage?.length || 1;
  return Math.round((cpuDelta / sysDelta) * online * 100 * 10) / 10;
}

async function getContainerCpuPct(id: string): Promise<number | null> {
  try {
    const raw = await docker.getContainer(id).stats({ stream: false });
    const sample = await normalizeStats(raw);
    return sample ? computeCpuPct(sample) : null;
  } catch {
    return null;
  }
}

let cache: { data: DockerMemoryStats; ts: number } | null = null;
const CACHE_MS = 20000;

export async function getDockerMemoryStats(nowMs: number = Date.now()): Promise<DockerMemoryStats> {
  if (cache && nowMs - cache.ts < CACHE_MS) return cache.data;

  let containers: DockerContainerInfo[] = [];
  try {
    const list = await docker.listContainers(); // running containers
    // Fetch per-container CPU% in parallel (each guarded → null on failure),
    // then assemble the final infos sorted by name.
    containers = (
      await Promise.all(
        list.map(async (c) => ({
          name: (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, ""),
          image: c.Image,
          state: c.State ?? "running",
          cpu_pct: await getContainerCpuPct(c.Id),
        })),
      )
    ).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    containers = [];
  }

  const used = await readDockerCgroupMemory();
  const data: DockerMemoryStats = {
    available: used !== null,
    total_used_bytes: used ?? 0,
    count: containers.length,
    containers,
    source: used !== null ? "cgroup" : "unavailable",
    sampled_at: new Date(nowMs).toISOString(),
  };
  cache = { data, ts: nowMs };
  return data;
}
