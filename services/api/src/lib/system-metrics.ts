import { cpus, totalmem, freemem, loadavg, uptime } from "node:os";
import { statfs, readFile } from "node:fs/promises";

interface CpuTotals { idle: number; total: number; }

let lastSample: { cpus: CpuTotals[]; ts: number } | null = null;

function snapshotCpus(): CpuTotals[] {
  return cpus().map((cpu) => {
    const t = cpu.times;
    const total = t.user + t.nice + t.sys + t.idle + t.irq;
    return { idle: t.idle, total };
  });
}

// /proc/meminfo and os.totalmem() report the host kernel's view, which
// is wrong inside a container. Read cgroup files directly so the gauge
// reflects what this container is allowed and using.
async function getContainerMemoryBytes(): Promise<{
  total: number;
  used: number;
  source: "cgroup-v2" | "cgroup-v1" | "host";
}> {
  // cgroup v2 (single hierarchy)
  try {
    const max = (await readFile("/sys/fs/cgroup/memory.max", "utf8")).trim();
    if (max !== "max") {
      const total = Number.parseInt(max, 10);
      if (Number.isFinite(total) && total > 0) {
        const cur = (await readFile("/sys/fs/cgroup/memory.current", "utf8")).trim();
        const used = Number.parseInt(cur, 10);
        if (Number.isFinite(used) && used >= 0) {
          return { total, used, source: "cgroup-v2" };
        }
      }
    }
  } catch {
    // expected when not on cgroup v2; fall through to v1
  }

  // cgroup v1 (legacy hierarchy). Sentinel for "unlimited" sits near 2^63;
  // anything above 1e18 is treated as no-cap and falls through.
  try {
    const limitRaw = (await readFile("/sys/fs/cgroup/memory/memory.limit_in_bytes", "utf8")).trim();
    const total = Number.parseInt(limitRaw, 10);
    if (Number.isFinite(total) && total > 0 && total < 1e18) {
      const usageRaw = (await readFile("/sys/fs/cgroup/memory/memory.usage_in_bytes", "utf8")).trim();
      const used = Number.parseInt(usageRaw, 10);
      if (Number.isFinite(used) && used >= 0) {
        return { total, used, source: "cgroup-v1" };
      }
    }
  } catch {
    // not v1 either; fall through to host
  }

  // Host fallback. Tagged so we can spot regressions in the JSON response.
  const total = totalmem();
  const free = freemem();
  return { total, used: total - free, source: "host" };
}

export interface SystemMetrics {
  cpu: {
    cores: number;
    usage_pct: number;        // average across cores, 0-100
    per_core_pct: number[];   // length === cores
    load: { one: number; five: number; fifteen: number };
  };
  memory: {
    used_bytes: number;
    free_bytes: number;
    total_bytes: number;
    used_pct: number;
    source: "cgroup-v2" | "cgroup-v1" | "host";
  };
  disk: Array<{
    path: string;
    used_bytes: number;
    free_bytes: number;
    total_bytes: number;
    used_pct: number;
  }>;
  uptime_seconds: number;
  sampled_at: string;
}

export async function getSystemMetrics(): Promise<SystemMetrics> {
  // CPU sampling: compute per-core usage from the delta between this and the
  // previous snapshot. The first call returns 0% across the board because
  // there's no prior snapshot to subtract from - primeCpuSampler() at startup
  // makes sure that's not what the dashboard sees on its first request.
  const current = snapshotCpus();
  let perCore: number[];
  if (lastSample && lastSample.cpus.length === current.length) {
    perCore = current.map((cur, i) => {
      const prev = lastSample!.cpus[i];
      const idleDelta = cur.idle - prev.idle;
      const totalDelta = cur.total - prev.total;
      if (totalDelta <= 0) return 0;
      return Math.max(0, Math.min(100, 100 * (1 - idleDelta / totalDelta)));
    });
  } else {
    perCore = current.map(() => 0);
  }
  lastSample = { cpus: current, ts: Date.now() };

  const usagePct = perCore.length > 0
    ? perCore.reduce((a, b) => a + b, 0) / perCore.length
    : 0;
  const [load1, load5, load15] = loadavg();

  const mem = await getContainerMemoryBytes();
  const memTotal = mem.total;
  const memUsed = Math.min(mem.used, memTotal);
  const memFree = Math.max(0, memTotal - memUsed);

  // Disk - sample the well-known paths inside the API container
  const diskPaths = ["/", "/app", "/app/skills"];
  const disk: SystemMetrics["disk"] = [];
  for (const path of diskPaths) {
    try {
      const s = await statfs(path);
      const totalBytes = Number(s.bsize) * Number(s.blocks);
      const freeBytes = Number(s.bsize) * Number(s.bavail);
      const usedBytes = totalBytes - freeBytes;
      disk.push({
        path,
        used_bytes: usedBytes,
        free_bytes: freeBytes,
        total_bytes: totalBytes,
        used_pct: totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0,
      });
    } catch {
      // fire-and-forget: Path doesn't exist in this container layout - skip silently
    }
  }

  return {
    cpu: {
      cores: current.length,
      usage_pct: Math.round(usagePct * 10) / 10,
      per_core_pct: perCore.map((p) => Math.round(p * 10) / 10),
      load: { one: load1, five: load5, fifteen: load15 },
    },
    memory: {
      used_bytes: memUsed,
      free_bytes: memFree,
      total_bytes: memTotal,
      used_pct: memTotal > 0 ? Math.round((memUsed / memTotal) * 1000) / 10 : 0,
      source: mem.source,
    },
    disk,
    uptime_seconds: Math.floor(uptime()),
    sampled_at: new Date().toISOString(),
  };
}

// Take an initial snapshot at API startup so the first request returns real
// CPU values rather than zeros across the board.
export function primeCpuSampler(): void {
  lastSample = { cpus: snapshotCpus(), ts: Date.now() };
}
