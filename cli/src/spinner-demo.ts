/**
 * Manual smoke test for the SandCastles spinner.
 *
 * Run: npx tsc src/spinner.ts src/spinner-demo.ts --outDir /tmp/sc-spin-demo \
 *        --target ES2020 --module commonjs --esModuleInterop --skipLibCheck
 *      node /tmp/sc-spin-demo/spinner-demo.js
 */

import { thinking, streaming, tooling } from "./spinner.js";

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function main(): Promise<void> {
  console.error("Demo: tower (thinking) 8s → tide (streaming) 8s → flag (tooling) 4s\n");

  await thinking(async (s) => {
    for (let i = 0; i < 8; i++) {
      await sleep(1000);
      s.tokens = 0; // thinking: no tokens yet
    }
  }, { finalMessage: "Sandcastled" });

  await streaming(async (s) => {
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      s.tokens += 15;
    }
  }, { finalMessage: "Streamed" });

  await tooling(async (s) => {
    for (let i = 0; i < 4; i++) {
      await sleep(1000);
      s.tokens += 256;
    }
  }, { finalMessage: "Tool complete" });

  console.error("\nDemo done.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
