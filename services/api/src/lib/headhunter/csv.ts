/** In-app CSV export (opens in Excel/Sheets). No Google OAuth. */
import type { StoredJob } from "./store.js";

function esc(v: unknown): string {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const COLUMNS: Array<[string, (j: StoredJob) => unknown]> = [
  ["Score", (j) => j.score ?? ""],
  ["Title", (j) => j.title],
  ["Company", (j) => j.company],
  ["Location", (j) => j.location],
  ["Remote", (j) => (j.remote ? "Yes" : "No")],
  ["Salary", (j) => j.salary ?? ""],
  ["Status", (j) => j.status],
  ["Source", (j) => j.source],
  ["Matching Skills", (j) => j.matching_skills.join("; ")],
  ["Missing Skills", (j) => j.missing_skills.join("; ")],
  ["Explanation", (j) => j.explanation ?? ""],
  ["URL", (j) => j.url],
  ["Posted", (j) => j.posted_at ?? ""],
];

export function jobsToCsv(jobs: StoredJob[]): string {
  const header = COLUMNS.map(([h]) => esc(h)).join(",");
  const rows = jobs.map((j) => COLUMNS.map(([, get]) => esc(get(j))).join(","));
  return [header, ...rows].join("\r\n");
}
