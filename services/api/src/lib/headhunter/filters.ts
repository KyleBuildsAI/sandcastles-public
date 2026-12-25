/**
 * Hard, cheap, pre-AI filters (ported from the OpenClaw job-radar PIPELINE).
 * These run before any LLM call to save cost: they drop obviously-wrong roles
 * (non-US when us_only, wrong seniority, hard advanced-degree requirement).
 */
import type { RawJob } from "./types.js";

const NON_US_HINTS = [
  "(m/w/d)", "(m/f/d)", "gmbh", " ug ", "s.r.l", "b.v.", "pvt ltd", "sp. z o.o",
  "united kingdom", "germany", "france", "spain", "india", "canada", "australia",
  "netherlands", "poland", "brazil", "emea", "apac", "latam",
];
const US_HINTS = ["united states", "usa", ", us", " us ", "u.s.", "remote", "america"];

const SENIORITY_BLOCK = [
  "principal", "director", "vp ", "vice president", "head of", "chief",
  "intern", "internship", "co-op", "coop", "student", "apprentice",
];

// Only blocks HARD requirements, respecting "or equivalent" / "preferred".
const HARD_DEGREE = [
  /\b(phd|ph\.d|doctorate)\b[^.]{0,40}\b(required|must have|mandatory)\b/i,
  /\b(required|must have|mandatory)\b[^.]{0,40}\b(phd|ph\.d|doctorate|master'?s|graduate degree)\b/i,
  /\bmaster'?s degree (is )?required\b/i,
];
const DEGREE_SOFTENERS = /(or equivalent|preferred|desired|a plus|nice to have|bonus)/i;

export interface FilterVerdict {
  filtered: boolean;
  reason: string | null;
}

export interface FilterOpts {
  usOnly: boolean;
  remoteOnly: boolean;
  minSalary: number | null;
}

export function hardFilter(job: RawJob, opts: FilterOpts): FilterVerdict {
  const loc = job.location.toLowerCase();
  const head = job.description.slice(0, 600).toLowerCase();
  const title = job.title.toLowerCase();

  if (opts.remoteOnly && !job.remote && !/remote/i.test(loc)) {
    return { filtered: true, reason: "not remote" };
  }

  // Salary floor is soft: only drop when a KNOWN max is below the floor, so
  // the many postings with no listed salary still pass through.
  if (opts.minSalary && job.salary_max && job.salary_max > 0 && job.salary_max < opts.minSalary) {
    return { filtered: true, reason: `below $${opts.minSalary.toLocaleString()} floor` };
  }

  if (opts.usOnly && !job.remote) {
    const looksNonUS = NON_US_HINTS.some((h) => loc.includes(h) || title.includes(h) || head.includes(h));
    const looksUS = US_HINTS.some((h) => loc.includes(h) || head.includes(h));
    if (looksNonUS && !looksUS) return { filtered: true, reason: "non-US location" };
  }

  if (SENIORITY_BLOCK.some((w) => title.includes(w))) {
    return { filtered: true, reason: "seniority mismatch (exec/intern)" };
  }

  for (const re of HARD_DEGREE) {
    const m = job.description.match(re);
    if (m) {
      // Respect softeners nearby.
      const around = job.description.slice(Math.max(0, (m.index ?? 0) - 60), (m.index ?? 0) + 120);
      if (!DEGREE_SOFTENERS.test(around)) return { filtered: true, reason: "hard advanced-degree requirement" };
    }
  }

  return { filtered: false, reason: null };
}
