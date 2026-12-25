// Tiny ANSI color helper. Strips escapes when stdout is not a TTY so piped
// output (and CI logs) stays clean. No external dep.
const isTTY = process.stdout.isTTY;
const ESC = "\x1b[";

function wrap(open: string, close: string): (text: string) => string {
  return (text: string): string => isTTY ? `${ESC}${open}m${text}${ESC}${close}m` : text;
}

// 256-color wrapper: ESC[38;5;<n>m for foreground
function wrap256(colorCode: number): (text: string) => string {
  return (text: string): string => isTTY ? `${ESC}38;5;${colorCode}m${text}${ESC}39m` : text;
}

export const c = {
  bold: wrap("1", "22"),
  dim: wrap("2", "22"),
  italic: wrap("3", "23"),
  red: wrap("31", "39"),
  green: wrap("32", "39"),
  yellow: wrap("33", "39"),
  blue: wrap("34", "39"),
  magenta: wrap("35", "39"),
  cyan: wrap("36", "39"),
  gray: wrap("90", "39"),
  // Sand palette for the castle banner
  sand: wrap256(222),       // warm light sand (light goldenrod)
  sandDark: wrap256(180),   // darker sand / wet sand (tan)
  sandLight: wrap256(229),  // highlight / dry sand top
};
