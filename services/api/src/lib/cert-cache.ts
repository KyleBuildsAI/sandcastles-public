import { connect } from "node:tls";

// Memoized PEM of the Caddy self-signed certificate. Captured once via a
// node:tls handshake against the caddy container on the docker network.
// Returns null on any failure - callers must tolerate it (the cert endpoint
// will respond 500 in that case).
let cachedCert: string | null = null;

// Try a few hostnames in order. Inside the docker compose network the caddy
// container is reachable as `sandcastles-caddy`; on bare hosts a 127.0.0.1
// fallback covers the dev case. We accept the cert without validation since
// the whole point of this dance is to *get* the untrusted cert.
// H12: Read server IP from env instead of hardcoding.
const SERVER_IP = process.env.SERVER_IP ?? "localhost";
const CANDIDATE_HOSTS: Array<{ host: string; servername: string }> = [
  { host: "sandcastles-caddy", servername: SERVER_IP },
  { host: "127.0.0.1", servername: SERVER_IP },
];

function tryHost(host: string, servername: string): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = connect(
      {
        host,
        port: 443,
        rejectUnauthorized: false,
        servername,
      },
      () => {
        const cert = socket.getPeerCertificate(true);
        socket.end();
        if (!cert || !cert.raw) { resolve(null); return; }
        const der = cert.raw;
        const b64 = der.toString("base64");
        const lines = b64.match(/.{1,64}/g) ?? [];
        resolve(`-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`);
      }
    );
    socket.on("error", () => resolve(null));
    socket.setTimeout(5000, () => { socket.destroy(); resolve(null); });
  });
}

export async function fetchSelfSignedCert(): Promise<string | null> {
  for (const cand of CANDIDATE_HOSTS) {
    const pem = await tryHost(cand.host, cand.servername);
    if (pem) return pem;
  }
  return null;
}

export async function getCachedCert(): Promise<string | null> {
  if (cachedCert) return cachedCert;
  cachedCert = await fetchSelfSignedCert();
  return cachedCert;
}
