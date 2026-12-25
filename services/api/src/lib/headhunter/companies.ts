/**
 * Company career-page sources. Each company below hosts its careers on a public
 * ATS (Greenhouse / Lever / Ashby) and is exposed as its OWN toggleable
 * JobSource (id `co:<slug>`), so the user can turn individual boards on/off and
 * judge them by their per-source results. Every slug was verified to return a
 * live board (see tests/hh-companies-probe.mjs); a dead/renamed slug just yields
 * [] defensively, never an error. Adding a company is one line.
 */
import { logEvent } from "../observability/logger.js";
import { fetchGreenhouse, fetchLever, fetchAshby } from "./ats.js";
import type { JobSource, RawJob } from "./types.js";

type Ats = "greenhouse" | "lever" | "ashby";
export interface Company { name: string; slug: string; ats: Ats; category: string }

const AI = "AI & ML companies";
const TECH = "Tech companies";

/** Curated, verified company boards. category drives UI grouping. */
export const COMPANIES: Company[] = [
  // ── AI & ML ──
  { name: "OpenAI", slug: "openai", ats: "ashby", category: AI },
  { name: "Anthropic", slug: "anthropic", ats: "greenhouse", category: AI },
  { name: "Databricks", slug: "databricks", ats: "greenhouse", category: AI },
  { name: "Scale AI", slug: "scaleai", ats: "greenhouse", category: AI },
  { name: "Cohere", slug: "cohere", ats: "ashby", category: AI },
  { name: "Mistral AI", slug: "mistral", ats: "lever", category: AI },
  { name: "Character.AI", slug: "character", ats: "ashby", category: AI },
  { name: "ElevenLabs", slug: "elevenlabs", ats: "ashby", category: AI },
  { name: "Deepgram", slug: "deepgram", ats: "ashby", category: AI },
  { name: "AssemblyAI", slug: "assemblyai", ats: "greenhouse", category: AI },
  { name: "LangChain", slug: "langchain", ats: "ashby", category: AI },
  { name: "Pinecone", slug: "pinecone", ats: "ashby", category: AI },
  { name: "Weaviate", slug: "weaviate", ats: "ashby", category: AI },
  { name: "Modal", slug: "modal", ats: "ashby", category: AI },
  { name: "Baseten", slug: "baseten", ats: "ashby", category: AI },
  { name: "Anyscale", slug: "anyscale", ats: "lever", category: AI },
  { name: "Fireworks AI", slug: "fireworksai", ats: "greenhouse", category: AI },
  { name: "Cerebras", slug: "cerebras", ats: "ashby", category: AI },
  { name: "SambaNova", slug: "sambanovasystems", ats: "greenhouse", category: AI },
  { name: "Harvey", slug: "harvey", ats: "ashby", category: AI },
  { name: "Sierra", slug: "sierra", ats: "ashby", category: AI },
  { name: "Cresta", slug: "cresta", ats: "greenhouse", category: AI },
  { name: "Writer", slug: "writer", ats: "ashby", category: AI },
  { name: "Synthesia", slug: "synthesia", ats: "ashby", category: AI },
  { name: "Imbue", slug: "imbue", ats: "greenhouse", category: AI },
  { name: "Abridge", slug: "abridge", ats: "ashby", category: AI },
  { name: "Cursor (Anysphere)", slug: "cursor", ats: "ashby", category: AI },
  { name: "Poolside", slug: "poolside", ats: "ashby", category: AI },
  { name: "Suno", slug: "suno", ats: "ashby", category: AI },
  { name: "Perplexity AI", slug: "perplexity", ats: "ashby", category: AI },
  { name: "Decagon", slug: "decagon", ats: "ashby", category: AI },
  { name: "Together AI", slug: "togetherai", ats: "greenhouse", category: AI },
  { name: "Lovable", slug: "lovable", ats: "greenhouse", category: AI },
  // ── Tech & startups ──
  { name: "Stripe", slug: "stripe", ats: "greenhouse", category: TECH },
  { name: "Figma", slug: "figma", ats: "greenhouse", category: TECH },
  { name: "GitLab", slug: "gitlab", ats: "greenhouse", category: TECH },
  { name: "Reddit", slug: "reddit", ats: "greenhouse", category: TECH },
  { name: "Coinbase", slug: "coinbase", ats: "greenhouse", category: TECH },
  { name: "Robinhood", slug: "robinhood", ats: "greenhouse", category: TECH },
  { name: "Brex", slug: "brex", ats: "greenhouse", category: TECH },
  { name: "Discord", slug: "discord", ats: "greenhouse", category: TECH },
  { name: "Dropbox", slug: "dropbox", ats: "greenhouse", category: TECH },
  { name: "Airtable", slug: "airtable", ats: "greenhouse", category: TECH },
  { name: "Palantir", slug: "palantir", ats: "lever", category: TECH },
  { name: "Datadog", slug: "datadog", ats: "greenhouse", category: TECH },
  { name: "Cloudflare", slug: "cloudflare", ats: "greenhouse", category: TECH },
  { name: "Instacart", slug: "instacart", ats: "greenhouse", category: TECH },
  { name: "Affirm", slug: "affirm", ats: "greenhouse", category: TECH },
  { name: "Gusto", slug: "gusto", ats: "greenhouse", category: TECH },
  { name: "MongoDB", slug: "mongodb", ats: "greenhouse", category: TECH },
  { name: "Elastic", slug: "elastic", ats: "greenhouse", category: TECH },
  { name: "Grafana Labs", slug: "grafanalabs", ats: "greenhouse", category: TECH },
  { name: "Amplitude", slug: "amplitude", ats: "greenhouse", category: TECH },
  { name: "Samsara", slug: "samsara", ats: "greenhouse", category: TECH },
  { name: "Verkada", slug: "verkada", ats: "greenhouse", category: TECH },
  { name: "Faire", slug: "faire", ats: "greenhouse", category: TECH },
  { name: "Nuro", slug: "nuro", ats: "greenhouse", category: TECH },
  { name: "Vanta", slug: "vanta", ats: "ashby", category: TECH },
  { name: "Webflow", slug: "webflow", ats: "greenhouse", category: TECH },
  { name: "Twilio", slug: "twilio", ats: "greenhouse", category: TECH },
  { name: "Asana", slug: "asana", ats: "greenhouse", category: TECH },
  { name: "Notion", slug: "notion", ats: "ashby", category: TECH },
  { name: "Linear", slug: "linear", ats: "ashby", category: TECH },
  { name: "Vercel", slug: "vercel", ats: "greenhouse", category: TECH },
  { name: "Ramp", slug: "ramp", ats: "ashby", category: TECH },
  { name: "Ashby", slug: "ashby", ats: "ashby", category: TECH },
  { name: "Sardine", slug: "sardine", ats: "ashby", category: TECH },
];

export const COMPANY_COUNT = COMPANIES.length;

function matchesQueries(text: string, queries: string[]): boolean {
  if (queries.length === 0) return true;
  const hay = text.toLowerCase();
  return queries.some((q) => {
    const terms = q.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
    if (terms.length === 0) return hay.includes(q.toLowerCase());
    const hits = terms.filter((w) => hay.includes(w)).length;
    return hits >= Math.ceil(terms.length / 2);
  });
}

async function fetchCompany(c: Company, sourceId: string): Promise<RawJob[]> {
  if (c.ats === "greenhouse") return fetchGreenhouse(c.name, c.slug, sourceId);
  if (c.ats === "lever") return fetchLever(c.name, c.slug, sourceId);
  return fetchAshby(c.name, c.slug, sourceId);
}

const atsLabel: Record<Ats, string> = { greenhouse: "Greenhouse", lever: "Lever", ashby: "Ashby" };

/** Turn one company into its own toggleable JobSource. */
function makeCompanySource(c: Company): JobSource {
  return {
    id: `co:${c.slug}`,
    name: c.name,
    kind: "ats",
    category: c.category,
    description: `${c.name} - official careers page (${atsLabel[c.ats]}), filtered to roles matching your queries.`,
    async fetch(queries) {
      try {
        const jobs = await fetchCompany(c, `co:${c.slug}`);
        return jobs.filter((j) => j.url && j.title && matchesQueries(`${j.title} ${j.description.slice(0, 400)}`, queries));
      } catch (e) {
        logEvent("warn", "headhunter", `company ${c.name} (${c.ats}) failed: ${e instanceof Error ? e.message : String(e)}`);
        return [];
      }
    },
  };
}

/** One JobSource per company. */
export const companySources: JobSource[] = COMPANIES.map(makeCompanySource);
