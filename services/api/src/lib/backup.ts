import docker from "./docker.js";
import { writeFile, readdir, unlink, stat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { logEvent } from "./observability/logger.js";
import { syncRepeatableCron } from "./queue.js";

const BACKUP_DIR = "/workspace/backups";

export async function runBackup(): Promise<{ filename: string; size: number }> {
  await mkdir(BACKUP_DIR, { recursive: true });

  const date = new Date().toISOString().split("T")[0];
  const filename = `sandcastles-${date}.sql`;
  const filepath = join(BACKUP_DIR, filename);

  // L6: Container name from env
  const container = docker.getContainer(process.env.POSTGRES_CONTAINER ?? "sandcastles-postgres");
  const exec = await container.exec({
    Cmd: ["pg_dump", "-U", "sandcastles", "-d", "sandcastles", "--clean", "--if-exists"],
    AttachStdout: true,
    AttachStderr: true,
  });

  const stream = await exec.start({});

  // Collect output
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    stream.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    stream.on("end", resolve);
    stream.on("error", reject);
  });

  const content = Buffer.concat(chunks);

  // Docker multiplexed stream: strip 8-byte frame headers
  // Each frame: [type(1) padding(3) size(4)] [payload(size)]
  const cleaned: Buffer[] = [];
  let offset = 0;
  while (offset < content.length) {
    if (offset + 8 > content.length) break;
    const frameSize = content.readUInt32BE(offset + 4);
    if (offset + 8 + frameSize > content.length) {
      cleaned.push(content.subarray(offset + 8));
      break;
    }
    cleaned.push(content.subarray(offset + 8, offset + 8 + frameSize));
    offset += 8 + frameSize;
  }

  const dump = Buffer.concat(cleaned);
  await writeFile(filepath, dump);

  const stats = await stat(filepath);
  logEvent("info", "backup", `Backup created: ${filename} (${Math.round(stats.size / 1024)}KB)`, {
    metadata: { filename, size: stats.size },
  });

  return { filename, size: stats.size };
}

export async function pruneBackups(retentionDays: number = 30): Promise<number> {
  try {
    const files = await readdir(BACKUP_DIR);
    const cutoff = Date.now() - retentionDays * 86400000;
    let deleted = 0;

    for (const file of files) {
      if (!file.startsWith("sandcastles-") || !file.endsWith(".sql")) continue;
      const filepath = join(BACKUP_DIR, file);
      const stats = await stat(filepath);
      if (stats.mtimeMs < cutoff) {
        await unlink(filepath);
        deleted++;
      }
    }
    return deleted;
  } catch {
    // fire-and-forget
    return 0;
  }
}

export async function listBackups(): Promise<Array<{ filename: string; size: number; date: string }>> {
  try {
    await mkdir(BACKUP_DIR, { recursive: true });
    const files = await readdir(BACKUP_DIR);
    const backups: Array<{ filename: string; size: number; date: string }> = [];

    for (const file of files) {
      if (!file.startsWith("sandcastles-") || !file.endsWith(".sql")) continue;
      const filepath = join(BACKUP_DIR, file);
      const stats = await stat(filepath);
      const dateMatch = file.match(/sandcastles-(\d{4}-\d{2}-\d{2})\.sql/);
      backups.push({
        filename: file,
        size: stats.size,
        date: dateMatch ? dateMatch[1] : new Date(stats.mtimeMs).toISOString().split("T")[0],
      });
    }

    return backups.sort((a, b) => b.date.localeCompare(a.date));
  } catch {
    // fire-and-forget
    return [];
  }
}

export async function scheduleDailyBackup(): Promise<void> {
  // Repeatable cron (4 AM Pacific); BullMQ fires the next run automatically.
  await syncRepeatableCron("backup-db", "0 4 * * *");
  logEvent("info", "backup", `Daily backup scheduled: "0 4 * * *" America/Los_Angeles`);
}
