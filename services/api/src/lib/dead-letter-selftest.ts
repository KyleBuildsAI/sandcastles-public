/**
 * Dead-letter self-test. A harmless job used to prove the DLQ end to end:
 * the FIRST execution of a given token throws (so an attempts:1 job fails
 * permanently and is dead-lettered), and any later execution of the same token
 * succeeds (so retrying it from the dashboard works). The token set lives in
 * process memory, which is all the proof flow needs (retry happens seconds
 * later in the same worker process).
 *
 * Triggered by POST /v1/dead-letter/_selftest, handled in lib/worker.ts.
 */
const seenTokens = new Set<string>();

export function runDlqSelftest(token: string): void {
  if (seenTokens.has(token)) {
    // Retry path: succeed so the dashboard "Retry" completes.
    return;
  }
  seenTokens.add(token);
  throw new Error(`DLQ self-test: forced permanent failure for token ${token}`);
}
