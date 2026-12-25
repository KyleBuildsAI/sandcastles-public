/**
 * Minimal RSS 2.0 reader - a self-contained scraping tool (no XML dependency)
 * for job boards that publish an RSS feed instead of a JSON API (e.g. We Work
 * Remotely). Regex-based and defensive: a bad response throws to the caller
 * (which logs and returns []), a malformed <item> is skipped, never crashing a
 * run. Handles the subset of RSS these boards emit: <item> with title / link /
 * guid / description / pubDate, plus WWR's <region> and <category>.
 */
const UA = "SandCastles-Headhunter/1.0 (+https://sandcastles.local)";
const TIMEOUT_MS = 20_000;

export interface RssItem {
  title: string;
  link: string;
  guid: string;
  description: string;
  pubDate: string | null;
  region: string;
  category: string;
}

/** Decode the XML/HTML entities these feeds use. &amp; is decoded last so an
 *  already-encoded entity isn't double-decoded. CDATA sections are unwrapped. */
function decodeEntities(s: string): string {
  return String(s ?? "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&#x27;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .trim();
}

/** Extract the text of the first <name>…</name> in an item block. */
function tag(block: string, name: string): string {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? decodeEntities(m[1]) : "";
}

export async function fetchRss(url: string): Promise<RssItem[]> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let xml: string;
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/rss+xml, application/xml, text/xml" },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    xml = await r.text();
  } finally {
    clearTimeout(t);
  }

  const out: RssItem[] = [];
  const items = xml.match(/<item[\s\S]*?<\/item>/gi) || [];
  for (const block of items) {
    const link = tag(block, "link") || tag(block, "guid");
    if (!link) continue;
    out.push({
      title: tag(block, "title"),
      link,
      guid: tag(block, "guid") || link,
      description: tag(block, "description"),
      pubDate: tag(block, "pubDate") || null,
      region: tag(block, "region"),
      category: tag(block, "category"),
    });
  }
  return out;
}
