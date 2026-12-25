/**
 * Whether the server reaches the internet, checked live against two independent sites; the first answer wins.
 * It is a built-in reply, so Sandy can still say the internet is down when her cloud model can't be reached.
 */
const PROBES = ["https://connectivitycheck.gstatic.com/generate_204", "https://www.cloudflare.com/cdn-cgi/trace"];
const TIMEOUT_MS = 3000;

export interface Connectivity { online: boolean; ms: number | null }

export async function checkInternet(fetcher: typeof fetch = fetch, probes: string[] = PROBES): Promise<Connectivity> {
  const started = Date.now();
  try {
    await Promise.any(probes.map(async url => {
      const response = await fetcher(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
      await response.text();
      if (response.status >= 500) throw new Error("probe answered " + response.status);
    }));
    return { online: true, ms: Date.now() - started };
  } catch {
    // Every probe failed or timed out: that is the answer, not an error.
    return { online: false, ms: null };
  }
}

export function internetSpeech(result: Connectivity): string {
  if (!result.online)
    return "The server can't reach the internet right now. I can still give you the time and job status, but search, the weather and my cloud model are out until it's back.";
  return `Yes, the server's internet is up. It reached the web in ${result.ms} milliseconds.`;
}
