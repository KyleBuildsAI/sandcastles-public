import { c } from "./colors.js";
import { getCliVersion } from "./version.js";
import { getMode, renderModeLabel } from "./mode.js";

// the owner's castle art with a sand color palette:
//   sand (222)      - walls, towers, structure
//   sandDark (180)  - borders, mortar, frame, moat
//   sandLight (229) - flags, highlights, windows
const CASTLE_ART = [
  c.sandDark("+-------------------------------------------+"),
  c.sandDark("|") + c.sand("                     ") + c.sandLight("|>") + c.sand("                    ") + c.sandDark("|"),
  c.sandDark("|") + c.sand("                    ") + c.sandLight("/|\\") + c.sand("                    ") + c.sandDark("|"),
  c.sandDark("|") + c.sand("             ") + c.sandLight("|>") + c.sand("    ") + c.sandDark("/") + c.sand("_|_") + c.sandDark("\\") + c.sand("     ") + c.sandLight("|>") + c.sand("            ") + c.sandDark("|"),
  c.sandDark("|") + c.sand("            ") + c.sandLight("/|\\") + c.sand("   ") + c.sandDark("|") + c.sand("     ") + c.sandDark("|") + c.sand("   ") + c.sandLight("/|\\") + c.sand("            ") + c.sandDark("|"),
  c.sandDark("|") + c.sand("           ") + c.sandDark("/") + c.sand("_|_") + c.sandDark("\\") + c.sand("  ") + c.sandDark("|") + c.sand("  ") + c.sandLight("+") + c.sand("  ") + c.sandDark("|") + c.sand("  ") + c.sandDark("/") + c.sand("_|_") + c.sandDark("\\") + c.sand("           ") + c.sandDark("|"),
  c.sandDark("|") + c.sand("          ") + c.sandDark("|") + c.sand("     ") + c.sandDark("|") + c.sand("_") + c.sandDark("|") + c.sand("     ") + c.sandDark("|") + c.sand("_") + c.sandDark("|") + c.sand("     ") + c.sandDark("|") + c.sand("          ") + c.sandDark("|"),
  c.sandDark("|") + c.sand("          ") + c.sandDark("|") + c.sand(" ") + c.sandLight("[+]") + c.sand(" ") + c.sandDark("|") + c.sand(" ") + c.sandDark("|") + c.sand("  ") + c.sandLight("_") + c.sand("  ") + c.sandDark("|") + c.sand(" ") + c.sandDark("|") + c.sand(" ") + c.sandLight("[+]") + c.sand(" ") + c.sandDark("|") + c.sand("          ") + c.sandDark("|"),
  c.sandDark("|") + c.sand("          ") + c.sandDark("|") + c.sand("     ") + c.sandDark("|") + c.sand(" ") + c.sandDark("|") + c.sand("  ") + c.sandLight("|") + c.sand("  ") + c.sandDark("|") + c.sand(" ") + c.sandDark("|") + c.sand("     ") + c.sandDark("|") + c.sand("          ") + c.sandDark("|"),
  c.sandDark("|") + c.sand("          ") + c.sandDark("|") + c.sand("_____") + c.sandDark("|") + c.sand("_") + c.sandDark("|") + c.sand("_____") + c.sandDark("|") + c.sand("_") + c.sandDark("|") + c.sand("_____") + c.sandDark("|") + c.sand("          ") + c.sandDark("|"),
  c.sandDark("|") + c.sand("          ") + c.sandDark("~~~~~~~~~~~~~~~~~~~~~~~") + c.sand("          ") + c.sandDark("|"),
  c.sandDark("+===========================================+"),
  c.sandDark("|") + c.bold(c.sandLight("           S A N D C A S T L E S           ")) + c.sandDark("|"),
  c.sandDark("+===========================================+"),
];

export function renderBanner(opts: { authenticated?: boolean; privacyOn?: boolean } = {}): string {
  const version = getCliVersion();
  const privacyLabel = opts.privacyOn ? c.green("Private") + c.dim(" (local workstation only)") : c.dim("Standard");
  const lines = [
    ...CASTLE_ART,
    "",
    c.sandDark(`  one harness \u00B7 every model \u00B7 total control \u00B7 v${version}`),
    `                  ${c.dim("mode:")} ${renderModeLabel(getMode())}    ${c.dim("privacy:")} ${privacyLabel}`,
    "",
  ];

  if (opts.authenticated) {
    lines.push(`  ${c.green("\u25CF")} ${c.dim("authenticated")}  ${c.dim("\u00B7")}  ${c.dim("type")} ${c.sandLight("help")} ${c.dim("for commands")}  ${c.dim("\u00B7")}  ${c.sandLight("exit")} ${c.dim("to quit")}`);
  } else {
    lines.push(`  ${c.yellow("\u25CF")} ${c.dim("not authenticated")}  ${c.dim("\u00B7")}  ${c.dim("run")} ${c.sandLight("login")} ${c.dim("to start")}`);
  }

  lines.push("");
  return lines.join("\n");
}

export function printBanner(
  opts: { authenticated?: boolean; privacyOn?: boolean } = {},
  stream: NodeJS.WriteStream = process.stdout
): void {
  if (stream.isTTY) {
    stream.write("\x1b[2J\x1b[H");
  }
  stream.write("\n");
  stream.write(renderBanner(opts));
}
