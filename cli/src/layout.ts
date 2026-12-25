/**
 * Turn-by-turn conversation layout helpers for the SandCastles REPL.
 *
 * All output goes to process.stdout. The spinner writes to stderr,
 * so these two channels never collide.
 *
 * Colors match SANDCASTLES.md brand palette - raw ANSI true-color.
 */

// ===== ANSI true-color helpers =====

const isTTY = process.stdout.isTTY;

function fgRgb(r: number, g: number, b: number): string {
  return isTTY ? `\x1b[38;2;${r};${g};${b}m` : "";
}
const RESET = isTTY ? "\x1b[0m" : "";

// Brand palette
const META_GRAY = fgRgb(102, 102, 102);     // #666666
const SAND_CHEVRON = fgRgb(212, 165, 116);  // #D4A574 (prompt chevron)
const DONE_GREEN = fgRgb(127, 227, 165);    // #7FE3A5
const ERROR_RED = fgRgb(248, 113, 113);     // #F87171

function metaGray(s: string): string {
  return `${META_GRAY}${s}${RESET}`;
}

// ===== Constants =====

export const FRAME_WIDTH = 45;        // banner outer width (kept for reference)
export const INTERIOR_WIDTH = 43;
export const RULE_CHAR = "\u2500";    // ─

function terminalWidth(): number {
  return process.stdout.columns || 80;
}

// ===== Input-frame state =====

let inInputFrame = false;

export function isInInputFrame(): boolean {
  return inInputFrame;
}

/**
 * Draws a full-width rule one line below the cursor, then restores
 * the cursor position. Called by the readline _refreshLine hook to
 * repaint the bottom rule after readline's clearScreenDown wipes it.
 */
export function drawBottomRuleBelow(): void {
  if (!isTTY) return;
  const w = terminalWidth();
  const line = metaGray(RULE_CHAR.repeat(w));
  process.stdout.write("\x1b7");              // save cursor (DECSC)
  process.stdout.write("\x1b[1B\x1b[1G");     // down 1 line, col 1
  process.stdout.write("\x1b[2K");            // clear that line
  process.stdout.write(line);                  // write the rule
  process.stdout.write("\x1b8");              // restore cursor (DECRC)
}

// ===== Internal: word-wrap with hanging indent =====

function wrapWithIndent(text: string, hangingIndent: number, width: number): string[] {
  const lines: string[] = [];
  const words = text.split(/(\s+)/);
  let currentLine = "";
  let currentLen = 0;
  const maxFirst = width;
  const maxSubsequent = width - hangingIndent;
  const indent = " ".repeat(hangingIndent);

  for (const word of words) {
    if (word.match(/^\s+$/)) {
      if (word.includes("\n")) {
        lines.push(currentLine);
        currentLine = "";
        currentLen = 0;
        const nlCount = (word.match(/\n/g) || []).length;
        for (let i = 1; i < nlCount; i++) lines.push("");
      } else if (currentLen > 0) {
        currentLine += " ";
        currentLen += 1;
      }
      continue;
    }
    const max = lines.length === 0 ? maxFirst : maxSubsequent;
    if (currentLen + word.length > max && currentLen > 0) {
      lines.push(currentLine);
      currentLine = indent + word;
      currentLen = hangingIndent + word.length;
    } else {
      currentLine += word;
      currentLen += word.length;
    }
  }
  if (currentLine.length > 0 || lines.length === 0) lines.push(currentLine);
  return lines;
}

// ===== Exported rendering helpers =====

/** Print a full-width horizontal rule in meta gray. */
export function rule(): void {
  const w = terminalWidth();
  process.stdout.write(metaGray(RULE_CHAR.repeat(w)) + "\n");
}

/**
 * Frame the next readline prompt between two rules.
 * TTY: prints top rule, blank line, bottom rule, then positions cursor
 * on the blank line. Sets inInputFrame = true so the readline hook
 * knows to redraw the bottom rule after clearScreenDown.
 * Non-TTY: just prints a rule.
 */
export function openInputFrame(): void {
  if (!isTTY) {
    rule();
    inInputFrame = false;
    return;
  }
  const w = terminalWidth();
  const line = metaGray(RULE_CHAR.repeat(w));
  process.stdout.write(line + "\n");          // top rule
  process.stdout.write("\n");                  // blank line for prompt
  process.stdout.write(line + "\n");          // bottom rule
  process.stdout.write("\x1b[2A\x1b[1G");     // cursor up 2, col 1
  inInputFrame = true;
}

/**
 * Called at the start of the 'line' event, BEFORE turn rendering.
 * Stops the readline hook from redrawing, then wipes the entire
 * 3-line input frame (top rule, input line, bottom rule).
 * Non-TTY: no-op.
 */
export function closeInputFrame(): void {
  inInputFrame = false;
  if (!isTTY) return;
  process.stdout.write("\x1b[2A\x1b[1G\x1b[0J");
}

/** Render the user's input as a styled turn. */
export function userTurn(text: string): void {
  // No cursor-clear needed - closeInputFrame already wiped the frame.
  const prefix = `  ${META_GRAY}you${RESET}  ${META_GRAY}\u203A${RESET}  `;
  const prefixLen = 10; // "  you  ›  " = 10 visible chars
  const width = terminalWidth();
  const wrapped = wrapWithIndent(text, prefixLen, width - prefixLen);

  process.stdout.write("\n" + prefix + wrapped[0] + "\n");
  for (let i = 1; i < wrapped.length; i++) {
    process.stdout.write(wrapped[i] + "\n");
  }
}

/** Render the assistant's response as a styled turn. */
export function assistantTurn(
  text: string,
  meta?: { elapsed?: string; inputTokens?: number; outputTokens?: number; verb?: string },
): void {
  const chevron = `${SAND_CHEVRON}\u276F${RESET}`;  // ❯ in sand
  const prefix = `  ${chevron}  `;
  const prefixLen = 5; // "  ❯  " = 5 visible chars
  const width = terminalWidth();
  const wrapped = wrapWithIndent(text, prefixLen, width - prefixLen);

  process.stdout.write("\n" + prefix + wrapped[0] + "\n");
  for (let i = 1; i < wrapped.length; i++) {
    process.stdout.write(wrapped[i] + "\n");
  }

  if (meta && (meta.elapsed || meta.inputTokens || meta.outputTokens)) {
    const verb = meta.verb ?? "Done";
    const fmt = (n: number) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    let metaLine = `     ${DONE_GREEN}\u25CF${RESET} ${verb}`;
    if (meta.elapsed) metaLine += ` ${META_GRAY}in ${meta.elapsed}${RESET}`;
    // Show ↑ input and ↓ output tokens
    const hasIn = meta.inputTokens && meta.inputTokens > 0;
    const hasOut = meta.outputTokens && meta.outputTokens > 0;
    if (hasIn || hasOut) {
      metaLine += `${META_GRAY} \u00B7`;
      if (hasIn) metaLine += ` \u2191 ${fmt(meta.inputTokens!)}`;
      if (hasOut) metaLine += ` \u2193 ${fmt(meta.outputTokens!)}`;
      metaLine += ` tokens${RESET}`;
    }
    process.stdout.write(metaLine + "\n");
  }
}

/** Render an error in the conversation. */
export function errorTurn(text: string): void {
  process.stdout.write(`\n  ${ERROR_RED}\u25CF${RESET} ${text}\n`);
}

/** Placeholder for slash-command output framing. */
export function slashOutput(): void {
  // No-op.
}
