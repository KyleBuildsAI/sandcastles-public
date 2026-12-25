/**
 * Tests for cli/src/banner.ts - the SandCastles ASCII-castle banner builder.
 *
 * Mirrors the node:test + cache-busting dynamic-import idiom from the API
 * service tests (skills-lib / wallets-routes) and the sibling CLI tests
 * (colors / mode). The `?t=` query suffix is a TEMPLATE LITERAL (not a static
 * string) so each test gets a fresh module instance.
 *
 * banner.ts statically imports:
 *   - { c }            from ./colors.js   - pure ANSI helper; captures
 *                                            process.stdout.isTTY at EVAL time.
 *   - getCliVersion    from ./version.js  - reads package.json (fs I/O). MOCKED
 *                                            to a deterministic string so the
 *                                            "v<version>" tail is assertable.
 *   - getMode,
 *     renderModeLabel  from ./mode.js     - pure (cached "plan" default). Kept
 *                                            REAL; its true-color label ANSI is
 *                                            emitted regardless of TTY state.
 *
 * Strategy: force process.stdout.isTTY = false BEFORE the dynamic import so the
 * colors.js wrappers become identity passthroughs and renderBanner() yields
 * plain, assertable text. (mode.js's renderModeLabel still emits raw 24-bit
 * escapes - those are TTY-independent, so we assert the trimmed "PLAN" label
 * and its colour bytes directly.) printBanner() is exercised against a fake
 * WriteStream and, for the default-argument path, by stubbing
 * process.stdout.write; the original isTTY descriptor + stdout.write are always
 * restored in finally blocks.
 *
 * The only true I/O dependency is version.js (package.json read), mocked below.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

type BannerModule = typeof import("../banner.js");

// ─── Deterministic version (banner.ts statically imports getCliVersion) ───────
const FAKE_VERSION = "9.9.9-test";

mock.module("../version.js", {
  namedExports: {
    getCliVersion: (): string => FAKE_VERSION,
  },
});

// ─── ANSI fragments that mode.ts emits for the default ("plan") label ─────────
// renderModeLabel("plan") → fgHex("#6BA4C9") + "PLAN" + RESET.
// 0x6B=107 0xA4=164 0xC9=201.
const PLAN_FG = "\x1b[38;2;107;164;201m";
const RESET = "\x1b[0m";
const PLAN_LABEL = `${PLAN_FG}PLAN${RESET}`;

// ─── Force a non-TTY stdout, load a fresh banner module, restore in finally ───
// colors.js reads process.stdout.isTTY at module-eval time; setting it false
// before the cache-busting import makes every c.* wrapper an identity function.
async function withNonTTY<T>(fn: (mod: BannerModule) => T | Promise<T>): Promise<T> {
  const stdout = process.stdout as unknown as Record<string, unknown>;
  const original = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(stdout, "isTTY", { value: false, configurable: true, writable: true, enumerable: true });
  try {
    const mod = (await import(`../banner.js?t=${Date.now()}-${Math.random()}`)) as BannerModule;
    return await fn(mod);
  } finally {
    if (original) {
      Object.defineProperty(process.stdout, "isTTY", original);
    } else {
      delete stdout.isTTY;
    }
  }
}

// A minimal fake WriteStream that records every write() and lets the test set
// isTTY. Only the members printBanner touches are implemented.
interface FakeStream {
  isTTY: boolean | undefined;
  writes: string[];
  write: (chunk: string) => boolean;
}
function fakeStream(isTTY: boolean | undefined): FakeStream {
  const writes: string[] = [];
  return {
    isTTY,
    writes,
    write(chunk: string): boolean {
      writes.push(chunk);
      return true;
    },
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// Export shape
// ══════════════════════════════════════════════════════════════════════════════

test("banner - exports renderBanner and printBanner as functions", async () => {
  await withNonTTY((mod) => {
    assert.equal(typeof mod.renderBanner, "function");
    assert.equal(typeof mod.printBanner, "function");
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// renderBanner - structural content (non-TTY → plain text, no ANSI from colors)
// ══════════════════════════════════════════════════════════════════════════════

test("renderBanner - default opts: castle art, title, tagline w/ version, plan mode, not-authenticated line", async () => {
  await withNonTTY((mod) => {
    const out = mod.renderBanner();
    assert.equal(typeof out, "string");

    // Castle frame + title bar (colors are passthrough at non-TTY).
    assert.ok(out.includes("S A N D C A S T L E S"), "title bar present");
    assert.ok(out.includes("+-------------------------------------------+"), "top frame present");
    assert.ok(out.includes("+===========================================+"), "double frame present");

    // Tagline with the mocked version stitched in (middle-dot · separators).
    assert.ok(
      out.includes(`one harness · every model · total control · v${FAKE_VERSION}`),
      "tagline includes mocked version",
    );

    // mode: + privacy: meta line. Default cached mode is "plan" → blue PLAN label.
    assert.ok(out.includes("mode:"), "mode label present");
    assert.ok(out.includes("privacy:"), "privacy label present");
    assert.ok(out.includes(PLAN_LABEL), "colored PLAN label present (mode.js raw ANSI)");

    // Default privacy (privacyOn falsy) → "Standard".
    assert.ok(out.includes("Standard"), "standard privacy default");
    assert.equal(out.includes("Private"), false, "no Private label when privacyOn off");

    // Default authenticated falsy → the not-authenticated guidance line.
    assert.ok(out.includes("not authenticated"), "not-authenticated state");
    assert.ok(out.includes("run"), "prompts to run login");
    assert.ok(out.includes("login"), "mentions login command");
    assert.equal(out.includes("type"), false, "no authenticated 'type help' hint when unauthenticated");
  });
});

test("renderBanner - authenticated:true switches to the authenticated guidance line", async () => {
  await withNonTTY((mod) => {
    const out = mod.renderBanner({ authenticated: true });
    assert.ok(out.includes("authenticated"), "authenticated word present");
    assert.equal(out.includes("not authenticated"), false, "not the unauthenticated line");
    // Authenticated line invites help/exit.
    assert.ok(out.includes("type"), "type hint present");
    assert.ok(out.includes("help"), "help command mentioned");
    assert.ok(out.includes("exit"), "exit command mentioned");
    assert.ok(out.includes("for commands"), "commands hint present");
    assert.ok(out.includes("to quit"), "quit hint present");
    // Authenticated line must not show the login prompt.
    assert.equal(out.includes("run"), false, "no login prompt when authenticated");
  });
});

test("renderBanner - privacyOn:true renders 'Private' with the local-workstation note", async () => {
  await withNonTTY((mod) => {
    const out = mod.renderBanner({ privacyOn: true });
    assert.ok(out.includes("Private"), "Private label present");
    assert.ok(out.includes("(local workstation only)"), "local-workstation note present");
    assert.equal(out.includes("Standard"), false, "Standard not shown when privacyOn");
  });
});

test("renderBanner - authenticated:true + privacyOn:true combine both branches", async () => {
  await withNonTTY((mod) => {
    const out = mod.renderBanner({ authenticated: true, privacyOn: true });
    assert.ok(out.includes("authenticated"));
    assert.equal(out.includes("not authenticated"), false);
    assert.ok(out.includes("Private"));
    assert.ok(out.includes("(local workstation only)"));
  });
});

test("renderBanner - authenticated:false + privacyOn:false explicit equals default opts output", async () => {
  await withNonTTY((mod) => {
    const explicit = mod.renderBanner({ authenticated: false, privacyOn: false });
    const defaulted = mod.renderBanner();
    assert.equal(explicit, defaulted, "explicit falsy opts match the no-arg default");
  });
});

test("renderBanner - output is multi-line and ends with a trailing blank line", async () => {
  await withNonTTY((mod) => {
    const out = mod.renderBanner();
    const lines = out.split("\n");
    // 14 castle-art lines + "" + tagline + meta line + "" + status line + ""
    assert.equal(lines.length, 20, "exact line count for the default banner");
    // Last pushed entry is "" → join leaves a trailing empty segment.
    assert.equal(lines[lines.length - 1], "", "trailing blank line");
    // The blank separator line right after the 14-entry castle art (index 14).
    assert.equal(lines[14], "", "blank line after castle art");
    // Title bar lives within the castle-art block.
    assert.ok(lines.slice(0, 14).some((l) => l.includes("S A N D C A S T L E S")));
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// printBanner - fake WriteStream branches
// ══════════════════════════════════════════════════════════════════════════════

test("printBanner - TTY stream: clears screen, writes leading newline, then the banner", async () => {
  await withNonTTY((mod) => {
    const stream = fakeStream(true);
    mod.printBanner({}, stream as unknown as NodeJS.WriteStream);
    // Three writes: clear-screen, "\n", rendered banner.
    assert.equal(stream.writes.length, 3, "three write() calls for a TTY");
    assert.equal(stream.writes[0], "\x1b[2J\x1b[H", "clear-screen + home cursor first");
    assert.equal(stream.writes[1], "\n", "leading newline second");
    assert.equal(stream.writes[2], mod.renderBanner({}), "banner body matches renderBanner({})");
    assert.ok(stream.writes[2].includes("S A N D C A S T L E S"));
  });
});

test("printBanner - non-TTY stream: skips the clear-screen escape", async () => {
  await withNonTTY((mod) => {
    const stream = fakeStream(false);
    mod.printBanner({}, stream as unknown as NodeJS.WriteStream);
    // Two writes only: "\n" then the banner. No clear-screen.
    assert.equal(stream.writes.length, 2, "two write() calls when not a TTY");
    assert.equal(stream.writes[0], "\n", "leading newline first");
    assert.equal(stream.writes[1], mod.renderBanner({}), "banner body second");
    assert.equal(stream.writes.some((w) => w.includes("\x1b[2J")), false, "no clear-screen escape");
  });
});

test("printBanner - isTTY undefined (piped) is treated as falsy → no clear-screen", async () => {
  await withNonTTY((mod) => {
    const stream = fakeStream(undefined);
    mod.printBanner({}, stream as unknown as NodeJS.WriteStream);
    assert.equal(stream.writes.length, 2, "two writes when isTTY is undefined");
    assert.equal(stream.writes[0], "\n");
    assert.equal(stream.writes.some((w) => w.includes("\x1b[2J")), false);
  });
});

test("printBanner - forwards opts through to renderBanner (authenticated + privacy)", async () => {
  await withNonTTY((mod) => {
    const stream = fakeStream(false);
    mod.printBanner({ authenticated: true, privacyOn: true }, stream as unknown as NodeJS.WriteStream);
    const body = stream.writes[stream.writes.length - 1];
    assert.equal(body, mod.renderBanner({ authenticated: true, privacyOn: true }), "opts forwarded");
    assert.ok(body.includes("authenticated"));
    assert.equal(body.includes("not authenticated"), false);
    assert.ok(body.includes("Private"));
  });
});

test("printBanner - default stream argument writes to process.stdout (stubbed)", async () => {
  await withNonTTY((mod) => {
    const realWrite = process.stdout.write.bind(process.stdout);
    const captured: string[] = [];
    // Stub stdout.write; isTTY is already false (set by withNonTTY), so the
    // clear-screen branch is skipped and we expect exactly two writes.
    (process.stdout as unknown as { write: (chunk: string) => boolean }).write = (chunk: string): boolean => {
      captured.push(chunk);
      return true;
    };
    try {
      mod.printBanner();
    } finally {
      (process.stdout as unknown as { write: typeof realWrite }).write = realWrite;
    }
    assert.equal(captured.length, 2, "default stream → process.stdout, non-TTY → two writes");
    assert.equal(captured[0], "\n", "leading newline written to stdout");
    assert.ok(captured[1].includes("S A N D C A S T L E S"), "banner written to stdout");
  });
});

// Keep the linter aware `mock` is intentionally imported for the shared harness
// shape (the module mock above uses it; this also documents intent).
void mock;
