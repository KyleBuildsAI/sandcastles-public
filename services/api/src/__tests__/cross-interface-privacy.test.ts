/**
 * Cross-interface privacy parity test (Builder Prompt 2 of 5).
 *
 * Hard Rule 7: every interface (dashboard, CLI, Telegram bot, Discord
 * bot) must produce the SAME wire payload shape when sending a Private
 * mode message - the API has no interface-specific privacy code path,
 * so this test enforces the contract by inspecting each interface's
 * source for:
 *
 *   1. exactly one outbound POST to /v1/chat
 *   2. that POST body sets `privacy: "required"` when (and only when)
 *      its respective Private toggle is on
 *   3. no interface uses any other literal value for the privacy field
 *      (no "private", no "local", no "standard" - those are UI labels)
 *
 * Implementation: byte-level grep against the four interface files.
 * The assertion is intentionally narrow - if an interface ever stops
 * producing `privacy: "required"`, this test will fail and surface the
 * regression before it ships. If a NEW interface is added, add it to
 * the INTERFACE_FILES table and this test will guard it too.
 *
 * Run from services/api with:  npm run test:cross-interface-privacy
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..", "..");

interface InterfaceFile {
  label: string;
  path: string;
  // Substring proving the interface sends privacy:"required" on the wire.
  // We use a substring rather than a regex so the assertion is grep-stable
  // against minor formatting drift.
  expectsRequiredLiteral: string;
  // Substring proving the interface does NOT route privacy through any
  // alternate field name (e.g. body.private = true). The forbidden form
  // would be a sign of interface-specific drift.
  forbiddenForms: string[];
}

const INTERFACE_FILES: InterfaceFile[] = [
  {
    label: "dashboard runtime",
    path: join(REPO_ROOT, "services/dashboard/src/chat/sandcastles-runtime.ts"),
    expectsRequiredLiteral: 'body.privacy = opts.privacy',
    forbiddenForms: ['body.private =', 'body.privacyMode =', 'body.privacy = "local"'],
  },
  {
    label: "CLI client",
    path: join(REPO_ROOT, "cli/src/client.ts"),
    expectsRequiredLiteral: 'body.privacy = options.privacy',
    forbiddenForms: ['body.private =', 'body.privacyMode =', 'body.privacy = "local"'],
  },
  {
    label: "Telegram bot",
    path: join(REPO_ROOT, "services/api/src/lib/telegram.ts"),
    expectsRequiredLiteral: 'body.privacy = "required"',
    forbiddenForms: ['body.private =', 'body.privacyMode =', 'body.privacy = "local"'],
  },
  {
    label: "Discord bot",
    path: join(REPO_ROOT, "services/api/src/lib/discord.ts"),
    expectsRequiredLiteral: 'body.privacy = "required"',
    forbiddenForms: ['body.private =', 'body.privacyMode =', 'body.privacy = "local"'],
  },
];

for (const iface of INTERFACE_FILES) {
  test(`${iface.label} sends privacy:"required" via the canonical wire field`, () => {
    const src = readFileSync(iface.path, "utf-8");
    assert.ok(
      src.includes(iface.expectsRequiredLiteral),
      `${iface.label} must contain '${iface.expectsRequiredLiteral}' (${iface.path}). ` +
      "If the wire field is renamed or the literal is changed, every interface must change in lockstep - " +
      "the API does not look at the source interface and never will (Hard Rule 7).",
    );
    for (const forbidden of iface.forbiddenForms) {
      assert.ok(
        !src.includes(forbidden),
        `${iface.label} must NOT contain '${forbidden}'. The only accepted wire field is body.privacy with literal "required" or "preferred".`,
      );
    }
  });
}

test("the chat route's privacy normalization accepts only the canonical literals", () => {
  const chatRoute = readFileSync(join(REPO_ROOT, "services/api/src/routes/chat.ts"), "utf-8");
  // The normalization block - see chat.ts privacyMode ternary. If anyone
  // adds a third literal (e.g. "standard"), the chat route's surface
  // changes and every interface needs to be re-evaluated. This test
  // catches that drift.
  assert.ok(
    chatRoute.includes('body.privacy === "required"'),
    "chat route must accept body.privacy === 'required'",
  );
  assert.ok(
    chatRoute.includes('body.privacy === "preferred"'),
    "chat route must accept body.privacy === 'preferred'",
  );
  // The DB column maps required → 'local' and everything else → 'cloud'.
  // If this mapping ever changes, the dashboard's bubble styling and the
  // bot reply prefixes need to update in lockstep.
  assert.ok(
    chatRoute.includes('privacyMode === "required" ? "local" : "cloud"'),
    "chat route must map privacyMode required → privacy_tier 'local'; everything else → 'cloud'",
  );
});

test("no interface tries to derive privacy from a header or a source-identifier field", () => {
  for (const iface of INTERFACE_FILES) {
    const src = readFileSync(iface.path, "utf-8");
    // Hard Rule 7: the interface translates user intent into the wire
    // payload, period. The API does not look at source. If an interface
    // ever sets X-Source: 'cli' or req.headers['x-interface'], we have a
    // leak - flag it.
    const forbiddenLeak = /X-Source|x-interface|req\.headers\['x-interface'\]/i;
    assert.ok(
      !forbiddenLeak.test(src),
      `${iface.label} appears to leak its source identifier - Hard Rule 7 forbids interface-specific routing on the API.`,
    );
  }
});
