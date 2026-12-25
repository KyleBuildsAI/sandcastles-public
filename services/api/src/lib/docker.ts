import Docker from "dockerode";

const docker = new Docker({ socketPath: "/var/run/docker.sock" });

export async function testDockerConnection(): Promise<void> {
  await docker.ping();
}

export default docker;
