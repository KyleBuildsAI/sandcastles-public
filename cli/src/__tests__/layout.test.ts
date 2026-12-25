/**
 * Tests for cli/src/layout.ts - turn-by-turn conversation layout helpers.
 *
 * layout.ts is pure formatting that writes to process.stdout. There is NO
 * mock.module-able dependency (no commander, readline, fs, or fetch import);
 * the only I/O is process.stdout (.isTTY, .columns, .write). Several module
 * constants (isTTY and the ANSI palette/RESET) are captured at module-LOAD
 * time, so to exercise both the TTY and non-TTY branches we set
 * process.stdout.isTTY (and .columns) BEFORE each cache-busting dynamic import
 * (the `?t=` technique from skills-lib / wallets-routes tests).
 *
 * Per test: save the real isTTY/columns/write, install our overrides, capture
 * everything written, then restore in a finally. Pure helpers stay real.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

type LayoutModule = typeof import("../layout.js");

const out = process.stdout as unknown as Record<string, unknown>;

interface StdoutOverride {
  isTTY: boolean;
  columns: number | undefined;
}

interface Harness {
  mod: LayoutModule;
  writes: string[];
  joined: () => string;
  restore: () => void;
}

/**
 * Override process.stdout (isTTY/columns/write), then dynamically import a
 * fresh instance of layout.ts so its load-time isTTY/palette capture reflects
 * our override. Returns the module plus a write-capture buffer and a restore().
 */
async function loadWith(opts: StdoutOverride): Promise<Harness> {
  const realIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const realColumns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  const realWrite = process.stdout.write.bind(process.stdout);

  const writes: string[] = [];
  out.isTTY = opts.isTTY;
  out.columns = opts.columns;
  out.write = ((chunk: unknown): boolean => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;

  const mod = (await import(
    `../layout.js?t=${Date.now()}-${Math.random()}`
  )) as LayoutModule;

  const restore = (): void => {
    if (realIsTTY) Object.defineProperty(process.stdout, "isTTY", realIsTTY);
    else delete out.isTTY;
    if (realColumns) Object.defineProperty(process.stdout, "columns", realColumns);
    else delete out.columns;
    out.write = realWrite as unknown as typeof process.stdout.write;
  };

  return { mod, writes, joined: () => writes.join(""), restore };
}

// ─── Constants ────────────────────────────────────────────────────────────────

test("exports the brand-frame constants", async () => {
  const h = await loadWith({ isTTY: true, columns: 80 });
  try {
    assert.equal(h.mod.FRAME_WIDTH, 45);
    assert.equal(h.mod.INTERIOR_WIDTH, 43);
    assert.equal(h.mod.RULE_CHAR, "─");
  } finally {
    h.restore();
  }
});

// ─── isInInputFrame / openInputFrame / closeInputFrame (TTY) ──────────────────

test("input-frame lifecycle on a TTY: open sets flag, close clears it", async () => {
  const h = await loadWith({ isTTY: true, columns: 50 });
  try {
    assert.equal(h.mod.isInInputFrame(), false);

    h.mod.openInputFrame();
    assert.equal(h.mod.isInInputFrame(), true);
    const opened = h.joined();
    // top rule, blank line, bottom rule, then cursor-up-2/col-1
    const rule = "─".repeat(50);
    assert.ok(opened.includes(rule), "draws a full-width rule of column width");
    assert.ok(opened.includes("\x1b[2A\x1b[1G"), "repositions cursor up 2, col 1");
    // top + bottom rule => RULE_CHAR run appears at least twice
    const ruleCount = opened.split(rule).length - 1;
    assert.ok(ruleCount >= 2, "top and bottom rules both drawn");

    h.writes.length = 0;
    h.mod.closeInputFrame();
    assert.equal(h.mod.isInInputFrame(), false);
    // wipes the 3-line frame: up 2, col 1, clear-to-end-of-screen
    assert.equal(h.joined(), "\x1b[2A\x1b[1G\x1b[0J");
  } finally {
    h.restore();
  }
});

test("openInputFrame on a non-TTY falls back to a single rule and leaves flag false", async () => {
  const h = await loadWith({ isTTY: false, columns: 80 });
  try {
    h.mod.openInputFrame();
    assert.equal(h.mod.isInInputFrame(), false);
    // Non-TTY rule(): no ANSI color, just the rule chars + newline.
    assert.equal(h.joined(), "─".repeat(80) + "\n");
  } finally {
    h.restore();
  }
});

test("closeInputFrame on a non-TTY only resets the flag (no escape writes)", async () => {
  const h = await loadWith({ isTTY: false, columns: 80 });
  try {
    h.mod.openInputFrame(); // flag stays false on non-TTY
    h.writes.length = 0;
    h.mod.closeInputFrame();
    assert.equal(h.mod.isInInputFrame(), false);
    assert.equal(h.joined(), "");
  } finally {
    h.restore();
  }
});

// ─── drawBottomRuleBelow ──────────────────────────────────────────────────────

test("drawBottomRuleBelow on a TTY emits save/move/clear/rule/restore sequence", async () => {
  const h = await loadWith({ isTTY: true, columns: 30 });
  try {
    h.mod.drawBottomRuleBelow();
    const o = h.joined();
    assert.ok(o.startsWith("\x1b7"), "save cursor first");
    assert.ok(o.includes("\x1b[1B\x1b[1G"), "down one line, col 1");
    assert.ok(o.includes("\x1b[2K"), "clear the line");
    assert.ok(o.includes("─".repeat(30)), "rule spans the column width");
    assert.ok(o.endsWith("\x1b8"), "restore cursor last");
  } finally {
    h.restore();
  }
});

test("drawBottomRuleBelow on a non-TTY is a no-op", async () => {
  const h = await loadWith({ isTTY: false, columns: 80 });
  try {
    h.mod.drawBottomRuleBelow();
    assert.equal(h.joined(), "");
  } finally {
    h.restore();
  }
});

// ─── rule ─────────────────────────────────────────────────────────────────────

test("rule on a TTY wraps the rule in color codes and a trailing newline", async () => {
  const h = await loadWith({ isTTY: true, columns: 12 });
  try {
    h.mod.rule();
    const o = h.joined();
    assert.ok(o.includes("─".repeat(12)));
    assert.ok(o.includes("\x1b[38;2;102;102;102m"), "meta-gray fg color");
    assert.ok(o.includes("\x1b[0m"), "reset");
    assert.ok(o.endsWith("\n"));
  } finally {
    h.restore();
  }
});

test("rule falls back to 80 columns when process.stdout.columns is unset", async () => {
  const h = await loadWith({ isTTY: false, columns: undefined });
  try {
    h.mod.rule();
    // terminalWidth() => columns || 80; non-TTY => no color
    assert.equal(h.joined(), "─".repeat(80) + "\n");
  } finally {
    h.restore();
  }
});

// ─── userTurn ───────────────────────────────────────────────────────────────

test("userTurn prints the 'you' prefix and the text on a single line when short", async () => {
  const h = await loadWith({ isTTY: true, columns: 80 });
  try {
    h.mod.userTurn("hello there");
    const o = h.joined();
    assert.ok(o.startsWith("\n"), "leading blank line");
    assert.ok(o.includes("you"), "you label");
    assert.ok(o.includes("›"), "chevron glyph");
    assert.ok(o.includes("hello there"), "the input text");
    assert.ok(o.endsWith("\n"));
  } finally {
    h.restore();
  }
});

test("userTurn wraps long input across multiple lines with hanging indent", async () => {
  const h = await loadWith({ isTTY: false, columns: 30 });
  try {
    const words = "alpha bravo charlie delta echo foxtrot golf hotel india";
    h.mod.userTurn(words);
    const o = h.joined();
    const lines = o.split("\n").filter((l) => l.length > 0);
    assert.ok(lines.length > 1, "input wrapped to more than one line");
    // First line carries the 'you' prefix; wrapped continuations are indented.
    assert.ok(lines[0].includes("you"));
    // A continuation line begins with the hanging indent (10 spaces).
    assert.ok(lines.slice(1).some((l) => l.startsWith("          ")));
  } finally {
    h.restore();
  }
});

test("userTurn handles an empty string (single wrapped line)", async () => {
  const h = await loadWith({ isTTY: false, columns: 40 });
  try {
    h.mod.userTurn("");
    const o = h.joined();
    // "\n" + prefix + "" + "\n"  → prefix present, text empty
    assert.ok(o.startsWith("\n"));
    assert.ok(o.includes("you"));
    assert.ok(o.endsWith("\n"));
  } finally {
    h.restore();
  }
});

test("userTurn preserves explicit newlines in the input", async () => {
  const h = await loadWith({ isTTY: false, columns: 80 });
  try {
    h.mod.userTurn("line one\nline two");
    const o = h.joined();
    assert.ok(o.includes("line one"));
    assert.ok(o.includes("line two"));
  } finally {
    h.restore();
  }
});

// ─── assistantTurn ──────────────────────────────────────────────────────────

test("assistantTurn without meta prints just the chevron-prefixed text", async () => {
  const h = await loadWith({ isTTY: true, columns: 80 });
  try {
    h.mod.assistantTurn("a short reply");
    const o = h.joined();
    assert.ok(o.startsWith("\n"));
    assert.ok(o.includes("❯"), "sand chevron glyph");
    assert.ok(o.includes("a short reply"));
    assert.ok(o.includes("\x1b[38;2;212;165;116m"), "sand-chevron color on TTY");
    // No meta line => no Done marker, no token glyphs.
    assert.equal(o.includes("Done"), false);
    assert.equal(o.includes("↑"), false);
  } finally {
    h.restore();
  }
});

test("assistantTurn with full meta prints Done line with elapsed and formatted tokens", async () => {
  const h = await loadWith({ isTTY: true, columns: 80 });
  try {
    h.mod.assistantTurn("reply body", {
      elapsed: "2.5s",
      inputTokens: 1234,
      outputTokens: 5678901,
    });
    const o = h.joined();
    assert.ok(o.includes("reply body"));
    assert.ok(o.includes("●"), "filled-circle status marker");
    assert.ok(o.includes("Done"), "default verb");
    assert.ok(o.includes("in 2.5s"), "elapsed segment");
    assert.ok(o.includes("↑ 1,234"), "input tokens with thousands separators");
    assert.ok(o.includes("↓ 5,678,901"), "output tokens with thousands separators");
    assert.ok(o.includes("tokens"));
    assert.ok(o.includes("\x1b[38;2;127;227;165m"), "done-green color on TTY");
  } finally {
    h.restore();
  }
});

test("assistantTurn uses a custom verb when provided", async () => {
  const h = await loadWith({ isTTY: false, columns: 80 });
  try {
    h.mod.assistantTurn("done thinking", { elapsed: "1s", verb: "Thought" });
    const o = h.joined();
    assert.ok(o.includes("Thought"));
    assert.ok(o.includes("in 1s"));
    // Only elapsed provided => no token segment.
    assert.equal(o.includes("↑"), false);
    assert.equal(o.includes("tokens"), false);
  } finally {
    h.restore();
  }
});

test("assistantTurn with only inputTokens shows the up-arrow segment, no down-arrow", async () => {
  const h = await loadWith({ isTTY: false, columns: 80 });
  try {
    h.mod.assistantTurn("x", { inputTokens: 42 });
    const o = h.joined();
    assert.ok(o.includes("Done"));
    assert.ok(o.includes("↑ 42"), "up arrow with input tokens");
    assert.equal(o.includes("↓"), false, "no down arrow without output tokens");
    assert.ok(o.includes("tokens"));
    // No elapsed provided => no 'in ' segment.
    assert.equal(o.includes(" in "), false);
  } finally {
    h.restore();
  }
});

test("assistantTurn with only outputTokens shows the down-arrow segment, no up-arrow", async () => {
  const h = await loadWith({ isTTY: false, columns: 80 });
  try {
    h.mod.assistantTurn("y", { outputTokens: 1000 });
    const o = h.joined();
    assert.ok(o.includes("↓ 1,000"), "down arrow with output tokens");
    assert.equal(o.includes("↑"), false, "no up arrow without input tokens");
  } finally {
    h.restore();
  }
});

test("assistantTurn with a zero-valued meta object prints no Done line", async () => {
  // meta present but elapsed/inputTokens/outputTokens all falsy → guard skips.
  const h = await loadWith({ isTTY: false, columns: 80 });
  try {
    h.mod.assistantTurn("plain", { inputTokens: 0, outputTokens: 0 });
    const o = h.joined();
    assert.ok(o.includes("plain"));
    assert.equal(o.includes("Done"), false);
    assert.equal(o.includes("●"), false);
  } finally {
    h.restore();
  }
});

test("assistantTurn wraps a long reply across multiple lines", async () => {
  const h = await loadWith({ isTTY: false, columns: 24 });
  try {
    h.mod.assistantTurn(
      "the quick brown fox jumps over the lazy sleeping dog again",
    );
    const o = h.joined();
    const lines = o.split("\n").filter((l) => l.length > 0);
    assert.ok(lines.length > 1, "reply wrapped");
    // Continuation lines carry the 5-space hanging indent.
    assert.ok(lines.slice(1).some((l) => l.startsWith("     ")));
  } finally {
    h.restore();
  }
});

// ─── errorTurn ────────────────────────────────────────────────────────────────

test("errorTurn prints the error marker and message (colored on TTY)", async () => {
  const h = await loadWith({ isTTY: true, columns: 80 });
  try {
    h.mod.errorTurn("something broke");
    const o = h.joined();
    assert.ok(o.startsWith("\n  "));
    assert.ok(o.includes("●"), "circle marker");
    assert.ok(o.includes("something broke"));
    assert.ok(o.includes("\x1b[38;2;248;113;113m"), "error-red color on TTY");
    assert.ok(o.endsWith("\n"));
  } finally {
    h.restore();
  }
});

test("errorTurn on a non-TTY omits color codes", async () => {
  const h = await loadWith({ isTTY: false, columns: 80 });
  try {
    h.mod.errorTurn("oops");
    const o = h.joined();
    assert.equal(o, "\n  ● oops\n");
  } finally {
    h.restore();
  }
});

// ─── slashOutput ──────────────────────────────────────────────────────────────

test("slashOutput is a no-op that returns undefined and writes nothing", async () => {
  const h = await loadWith({ isTTY: true, columns: 80 });
  try {
    const r = h.mod.slashOutput();
    assert.equal(r, undefined);
    assert.equal(h.joined(), "");
  } finally {
    h.restore();
  }
});
