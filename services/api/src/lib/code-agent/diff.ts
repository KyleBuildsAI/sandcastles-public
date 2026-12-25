/**
 * Minimal line diff for the Code agent's step transcript. Zero dependencies:
 * common prefix/suffix trim, then an LCS walk over the changed middle,
 * emitted as unified-style hunks ("-" removed, "+" added, " " context)
 * so the dashboard can color changes like a code review.
 */

const MAX_DIFF_LINES = 2000; // beyond this an LCS matrix is not worth it
const CONTEXT_LINES = 2;

interface DiffOp { kind: " " | "-" | "+"; line: string }

function lcsOps(beforeLines: string[], afterLines: string[]): DiffOp[] {
  const rows = beforeLines.length;
  const cols = afterLines.length;
  // DP table of LCS lengths, one flat Int32Array to keep memory predictable.
  const table = new Int32Array((rows + 1) * (cols + 1));
  const at = (row: number, col: number) => row * (cols + 1) + col;
  for (let row = rows - 1; row >= 0; row--) {
    for (let col = cols - 1; col >= 0; col--) {
      table[at(row, col)] = beforeLines[row] === afterLines[col]
        ? table[at(row + 1, col + 1)] + 1
        : Math.max(table[at(row + 1, col)], table[at(row, col + 1)]);
    }
  }
  const ops: DiffOp[] = [];
  let row = 0;
  let col = 0;
  while (row < rows && col < cols) {
    if (beforeLines[row] === afterLines[col]) {
      ops.push({ kind: " ", line: beforeLines[row] }); row++; col++;
    } else if (table[at(row + 1, col)] >= table[at(row, col + 1)]) {
      ops.push({ kind: "-", line: beforeLines[row] }); row++;
    } else {
      ops.push({ kind: "+", line: afterLines[col] }); col++;
    }
  }
  while (row < rows) { ops.push({ kind: "-", line: beforeLines[row++] }); }
  while (col < cols) { ops.push({ kind: "+", line: afterLines[col++] }); }
  return ops;
}

/** Collapse unchanged runs to CONTEXT_LINES around each change, with "@@" separators. */
function toHunks(ops: DiffOp[]): string {
  const keep = new Array<boolean>(ops.length).fill(false);
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind === " ") continue;
    for (let j = Math.max(0, i - CONTEXT_LINES); j <= Math.min(ops.length - 1, i + CONTEXT_LINES); j++) keep[j] = true;
  }
  const out: string[] = [];
  let skipping = false;
  for (let i = 0; i < ops.length; i++) {
    if (!keep[i]) { skipping = true; continue; }
    if (skipping && out.length > 0) out.push("@@");
    skipping = false;
    out.push(ops[i].kind + ops[i].line);
  }
  return out.join("\n");
}

/**
 * Diff two file states into unified-style text. `before` null means the file
 * is new (every line is an addition). Large inputs degrade gracefully to a
 * whole-file replace representation instead of an expensive LCS.
 */
export function lineDiff(before: string | null, after: string): string {
  const afterLines = after.split("\n");
  if (before === null || before === "") {
    return afterLines.map((line) => `+${line}`).join("\n");
  }
  if (before === after) return "(no changes)";
  const beforeLines = before.split("\n");

  // Trim the common prefix and suffix so the LCS only sees the changed middle.
  let start = 0;
  while (start < beforeLines.length && start < afterLines.length && beforeLines[start] === afterLines[start]) start++;
  let endBefore = beforeLines.length;
  let endAfter = afterLines.length;
  while (endBefore > start && endAfter > start && beforeLines[endBefore - 1] === afterLines[endAfter - 1]) { endBefore--; endAfter--; }

  const midBefore = beforeLines.slice(start, endBefore);
  const midAfter = afterLines.slice(start, endAfter);

  let midOps: DiffOp[];
  if (midBefore.length > MAX_DIFF_LINES || midAfter.length > MAX_DIFF_LINES) {
    midOps = [
      ...midBefore.map((line): DiffOp => ({ kind: "-", line })),
      ...midAfter.map((line): DiffOp => ({ kind: "+", line })),
    ];
  } else {
    midOps = lcsOps(midBefore, midAfter);
  }

  const ops: DiffOp[] = [
    ...beforeLines.slice(0, start).map((line): DiffOp => ({ kind: " ", line })),
    ...midOps,
    ...beforeLines.slice(endBefore).map((line): DiffOp => ({ kind: " ", line })),
  ];
  return toHunks(ops);
}
