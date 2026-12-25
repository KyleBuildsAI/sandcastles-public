import { randomUUID } from "node:crypto";
import { writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import docker from "../docker.js";
import { config } from "../config/env.js";

interface CodeExecuteInput {
  language: "python" | "javascript" | "bash";
  code: string;
  timeout?: number;
}

interface CodeExecuteOutput {
  success: boolean;
  result: string;
  error?: string;
  duration_ms: number;
}

const IMAGE_MAP: Record<string, string> = {
  python: "python:3.12-slim",
  javascript: "node:22-alpine",
  bash: "node:22-alpine",
};

const CMD_MAP: Record<string, { file: string; cmd: string[] }> = {
  python: { file: "code.py", cmd: ["python", "/workspace/.sandbox/CODE_ID/code.py"] },
  javascript: { file: "code.js", cmd: ["node", "/workspace/.sandbox/CODE_ID/code.js"] },
  bash: { file: "code.sh", cmd: ["sh", "/workspace/.sandbox/CODE_ID/code.sh"] },
};

const MAX_OUTPUT_BYTES = 50 * 1024;
const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";

let cachedVolumeName: string | null = null;

async function getWorkspaceVolumeName(): Promise<string> {
  if (cachedVolumeName) return cachedVolumeName;
  // Find the Docker volume backing our /workspace mount
  const info = await docker.getContainer(process.env.HOSTNAME ?? "").inspect();
  for (const mount of info.Mounts) {
    if (mount.Destination === WORKSPACE_DIR && mount.Name) {
      cachedVolumeName = mount.Name;
      return mount.Name;
    }
  }
  // Fallback: try common names
  cachedVolumeName = "sandcastles_sandcastles-workspace";
  return cachedVolumeName;
}

export async function executeCode(input: CodeExecuteInput): Promise<CodeExecuteOutput> {
  const { language, code } = input;
  const timeoutS = Math.min(input.timeout ?? config.SANDBOX_TIMEOUT_S, 60);
  const memoryMb = config.SANDBOX_MEMORY_MB;
  const networkMode = config.SANDBOX_NETWORK;

  const image = IMAGE_MAP[language];
  if (!image) {
    return { success: false, result: "", error: `Unsupported language: ${language}`, duration_ms: 0 };
  }

  const execId = randomUUID();
  const sandboxRelDir = `.sandbox/${execId}`;
  const sandboxLocalDir = join(WORKSPACE_DIR, sandboxRelDir);
  const cmdTemplate = CMD_MAP[language];
  const codeFileName = cmdTemplate.file;
  const containerCmd = cmdTemplate.cmd.map((s) => s.replace("CODE_ID", execId));

  const startTime = Date.now();

  try {
    // Create temp directory and write code file
    await mkdir(sandboxLocalDir, { recursive: true });
    await writeFile(join(sandboxLocalDir, codeFileName), code, "utf-8");

    // Create container (no AutoRemove - we need logs before removal)
    const volumeName = await getWorkspaceVolumeName();
    const container = await docker.createContainer({
      Image: image,
      Cmd: containerCmd,
      HostConfig: {
        Binds: [`${volumeName}:/workspace:ro`],
        NetworkMode: networkMode,
        Memory: memoryMb * 1024 * 1024,
        NanoCpus: 1_000_000_000,
      },
      AttachStdout: true,
      AttachStderr: true,
    });

    // Start container
    await container.start();

    // Wait for completion with timeout
    const waitPromise = container.wait();
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(async () => {
        try {
          await container.kill();
        } catch {
          // fire-and-forget: Container may already be gone
        }
        reject(new Error("Code execution timed out"));
      }, timeoutS * 1000)
    );

    let exitCode: number;
    try {
      const result = await Promise.race([waitPromise, timeoutPromise]);
      exitCode = (result as { StatusCode: number }).StatusCode;
    } catch (err) {
      // On timeout, clean up container
      try { await container.remove({ force: true }); } catch { /* ignore */ }
      const duration = Date.now() - startTime;
      return {
        success: false,
        result: "",
        error: err instanceof Error ? err.message : "Execution timed out",
        duration_ms: duration,
      };
    }

    // Capture logs before removing
    let output = "";
    try {
      const logs = await container.logs({ stdout: true, stderr: true, follow: false });
      output = demuxDockerStream(logs as Buffer);
    } catch {
      // fire-and-forget: Logs unavailable
    }

    // Remove container
    try { await container.remove({ force: true }); } catch { /* already gone */ }

    // Truncate output
    if (output.length > MAX_OUTPUT_BYTES) {
      output = output.substring(0, MAX_OUTPUT_BYTES) + "\n...[output truncated]";
    }

    const duration = Date.now() - startTime;

    if (exitCode !== 0) {
      return {
        success: false,
        result: output,
        error: `Process exited with code ${exitCode}`,
        duration_ms: duration,
      };
    }

    return { success: true, result: output, duration_ms: duration };
  } catch (err) {
    const duration = Date.now() - startTime;
    const errorMsg = err instanceof Error ? err.message : String(err);
    return { success: false, result: "", error: errorMsg, duration_ms: duration };
  } finally {
    // Clean up temp directory
    try {
      await rm(sandboxLocalDir, { recursive: true, force: true });
    } catch {
      // fire-and-forget: Best effort cleanup
    }
  }
}

function demuxDockerStream(buffer: Buffer): string {
  // Docker multiplexed stream: 8-byte header per frame
  // Header: [type(1)][0][0][0][size(4 big-endian)]
  // type: 1=stdout, 2=stderr
  const chunks: string[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    if (offset + 8 > buffer.length) break;

    const size = buffer.readUInt32BE(offset + 4);
    offset += 8;

    if (offset + size > buffer.length) {
      chunks.push(buffer.subarray(offset).toString("utf-8"));
      break;
    }

    chunks.push(buffer.subarray(offset, offset + size).toString("utf-8"));
    offset += size;
  }

  // If demux produced nothing, the stream might not be multiplexed (tty mode)
  if (chunks.length === 0 && buffer.length > 0) {
    return buffer.toString("utf-8");
  }

  return chunks.join("");
}
