/**
 * Deep Research pipeline: an orchestrator-worker system modeled on the public
 * write-ups from OpenAI Deep Research and Anthropic's multi-agent research
 * system (a lead agent plans, parallel subagents explore, a synthesis pass
 * combines).
 *
 *   1. PLAN     - a lead agent decomposes the question into focused
 *                 sub-questions, each with a few web-search queries.
 *   2. RESEARCH - subagents run in bounded parallel; each searches the web
 *                 (SearXNG), collects many sources, reads the most relevant
 *                 with FireCrawl, and writes a cited findings section.
 *   3. SYNTHESIZE - the lead agent merges every section into one comprehensive
 *                 markdown report.
 *
 * Runs in-process, fire-and-forget (like the Headhunter pipeline). Progress and
 * results are written to deep_research_runs so the UI can poll.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { query } from "../db.js";
import { chatCompletion } from "../llm.js";
import { parseLlmJson } from "../agents/json-parse.js";
import { searxngSearch, type SearchResult } from "../tools/web-search.js";
import { firecrawlEnabled, firecrawlScrapeMany } from "../headhunter/firecrawl.js";
import { logEvent } from "../observability/logger.js";

const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";
const ATTACHMENT_CONTEXT_CAP = 24_000;

// Resolve uploaded attachments to their extracted text, so a run can reason
// over documents the user attached in the research box (chat-composer parity).
async function attachmentsContext(attachmentIds: string[]): Promise<string> {
  if (!attachmentIds || attachmentIds.length === 0) return "";
  const rows = await query<{ original_filename: string; extracted_text_path: string | null; extracted_text_preview: string | null }>(
    "SELECT original_filename, extracted_text_path, extracted_text_preview FROM files WHERE id = ANY($1)",
    [attachmentIds],
  ).catch(() => ({ rows: [] as Array<{ original_filename: string; extracted_text_path: string | null; extracted_text_preview: string | null }> }));

  const parts: string[] = [];
  for (const f of rows.rows) {
    let text = f.extracted_text_preview ?? "";
    if (f.extracted_text_path) {
      const rel = f.extracted_text_path.replace(/^\/+/, "");
      const abs = join(WORKSPACE_DIR, rel);
      if (abs.startsWith(WORKSPACE_DIR)) {
        text = (await readFile(abs, "utf-8").catch(() => text)) || text;
      }
    }
    if (text.trim()) parts.push(`### Attached document: ${f.original_filename}\n${text.trim()}`);
    if (parts.join("\n\n").length > ATTACHMENT_CONTEXT_CAP) break;
  }
  return parts.join("\n\n").slice(0, ATTACHMENT_CONTEXT_CAP);
}

const MAX_SUBQUESTIONS = 8;
const SUBAGENT_CONCURRENCY = 3;
const QUERIES_PER_SUBQUESTION = 3;
const RESULTS_PER_SEARCH = 20;
const SCRAPE_PER_SUBAGENT = 4;

interface PlanItem { sub_question: string; queries: string[] }
interface SectionResult { subQuestion: string; findings: string; sourceCount: number; sources: Array<{ title: string; url: string }> }
interface Citation { n: number; title: string; url: string }

const PLANNER_SYSTEM =
  "You are the lead agent of a deep-research system. You decompose a research question into a set of focused, non-overlapping sub-questions that together comprehensively answer it, favoring breadth across independent angles. " +
  'Respond with JSON only: {"title": string, "sub_questions": [{"sub_question": string, "queries": [string, string, string]}]}. ' +
  `Give up to ${MAX_SUBQUESTIONS} sub-questions. For each, provide ${QUERIES_PER_SUBQUESTION} diverse web-search queries a researcher would run. The title is a concise report title.`;

const SUBAGENT_SYSTEM =
  "You are a research subagent. You are given a sub-question and a numbered list of web sources (titles, URLs, and excerpts). Write a thorough, factual findings section that answers your sub-question using only these sources. Cite sources inline as [n] with the numbers given. Note where sources disagree or are uncertain. Do not invent facts or citations.";

const SYNTH_SYSTEM =
  "You are the lead agent synthesizing a deep-research report. You receive findings from several parallel subagents. Write ONE comprehensive, well-structured markdown report that fully answers the research question. Use clean markdown with a single # title, ## section headings, ### subsections where useful, short paragraphs, and bullet lists. Write for an expert reader: specific, substantive, and well-organized. " +
  "CITATIONS: the findings contain inline [n] markers next to the claims they support. Preserve those [n] markers exactly, right after the sentences that use that information. Never renumber them, never merge them, and never invent new numbers.";

async function progress(runId: string, msg: string): Promise<void> {
  await query(
    "UPDATE deep_research_runs SET progress = progress || $2::jsonb, updated_at = NOW() WHERE id = $1",
    [runId, JSON.stringify([{ at: new Date().toISOString(), msg }])],
  ).catch(() => {});
}

async function makePlan(question: string, model: string | null, context: string): Promise<{ title: string; subQuestions: PlanItem[] }> {
  const contextBlock = context ? `\n\nThe user attached documents for context. Take them into account when planning sub-questions:\n${context}` : "";
  const resp = await chatCompletion(
    [
      { role: "system", content: PLANNER_SYSTEM },
      { role: "user", content: `Research question:\n${question}${contextBlock}` },
    ],
    model ?? undefined,
    // No jsonMode: some routed models reject the assistant-prefill it adds. The
    // planner prompt already demands JSON-only and parseLlmJson is fence-tolerant.
    { temperature: 0.4, maxTokens: 1600, costContext: "deep-research:plan" },
  );
  const parsed = parseLlmJson(resp.content) as { title?: string; sub_questions?: Array<{ sub_question?: string; queries?: string[] }> } | null;
  const subQuestions = (parsed?.sub_questions ?? [])
    .map((s) => ({
      sub_question: String(s.sub_question ?? "").trim(),
      queries: (Array.isArray(s.queries) ? s.queries : []).map((q) => String(q)).filter(Boolean).slice(0, QUERIES_PER_SUBQUESTION),
    }))
    .filter((s) => s.sub_question)
    .slice(0, MAX_SUBQUESTIONS);
  if (subQuestions.length === 0) subQuestions.push({ sub_question: question, queries: [question] });
  return { title: String(parsed?.title ?? question).slice(0, 200), subQuestions };
}

async function runSubagent(runId: string, mainQuestion: string, item: PlanItem, model: string | null): Promise<SectionResult> {
  // 1. Gather sources across this sub-question's queries (deduped by URL).
  const seen = new Set<string>();
  const sources: Array<{ title: string; url: string; snippet: string }> = [];
  const queries = item.queries.length ? item.queries : [item.sub_question];
  for (const q of queries) {
    let results: SearchResult[] = [];
    try {
      results = await searxngSearch(q, RESULTS_PER_SEARCH);
    } catch (e) {
      logEvent("warn", "deep-research", `search "${q}" failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    for (const r of results) {
      if (!r.url || seen.has(r.url)) continue;
      seen.add(r.url);
      sources.push({ title: r.title || r.url, url: r.url, snippet: r.snippet || "" });
    }
  }

  // 2. Persist every source found (this is what pushes the run into the
  //    hundreds-of-sources range as agents accumulate).
  for (const s of sources) {
    await query(
      `INSERT INTO deep_research_sources (run_id, sub_question, title, url, snippet)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (run_id, url) DO NOTHING`,
      [runId, item.sub_question, s.title.slice(0, 300), s.url, s.snippet.slice(0, 600)],
    ).catch(() => {});
  }

  // 3. Read the most relevant sources in full (bounded, credit-aware).
  let scraped = new Map<string, string>();
  if (firecrawlEnabled() && sources.length > 0) {
    try {
      scraped = await firecrawlScrapeMany(sources.slice(0, SCRAPE_PER_SUBAGENT).map((s) => s.url), 3);
      for (const url of scraped.keys()) {
        await query("UPDATE deep_research_sources SET scraped = true WHERE run_id = $1 AND url = $2", [runId, url]).catch(() => {});
      }
    } catch (e) {
      logEvent("warn", "deep-research", `scrape failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 4. Write a cited findings section from the gathered material.
  const context = sources
    .map((s, i) => {
      const body = scraped.get(s.url);
      return `[${i + 1}] ${s.title}\nURL: ${s.url}\n${body ? body.slice(0, 3000) : s.snippet}`;
    })
    .join("\n\n")
    .slice(0, 26000);

  const resp = await chatCompletion(
    [
      { role: "system", content: SUBAGENT_SYSTEM },
      { role: "user", content: `Overall research question: ${mainQuestion}\n\nYour sub-question: ${item.sub_question}\n\nSources:\n${context || "(no sources found)"}\n\nWrite your findings section now.` },
    ],
    model ?? undefined,
    { temperature: 0.4, maxTokens: 2200, costContext: "deep-research:subagent" },
  );
  return {
    subQuestion: item.sub_question,
    findings: resp.content,
    sourceCount: sources.length,
    sources: sources.map((s) => ({ title: s.title, url: s.url })),
  };
}

// Assign every actually-cited source a stable GLOBAL number across all sections
// and rewrite each section's local [n] markers to those global numbers, so the
// final report's [n] map to one consistent citation list. Uncited / invalid
// markers are dropped. Mutates each section's `findings`.
function buildCitations(sections: SectionResult[]): Citation[] {
  const citations: Citation[] = [];
  const urlToNum = new Map<string, number>();
  for (const sec of sections) {
    const cited = new Set<number>();
    for (const m of sec.findings.matchAll(/\[(\d+)\]/g)) cited.add(Number(m[1]));
    const localToGlobal = new Map<number, number>();
    for (const k of cited) {
      const src = sec.sources[k - 1];
      if (!src) continue;
      let g = urlToNum.get(src.url);
      if (!g) { g = citations.length + 1; citations.push({ n: g, title: src.title, url: src.url }); urlToNum.set(src.url, g); }
      localToGlobal.set(k, g);
    }
    sec.findings = sec.findings.replace(/\[(\d+)\]/g, (_m, k) => {
      const g = localToGlobal.get(Number(k));
      return g ? `[${g}]` : "";
    });
  }
  return citations;
}

// A single 5000+ token generation over all findings blows LiteLLM's 120s
// per-request timeout ("fetch failed"). To still produce a LONG report, the
// synthesis is split into halves: each part is its own bounded call (well under
// 120s) and they are stitched. Each part also has a raw-findings fallback so a
// model failure degrades gracefully instead of losing the whole report.
async function synthesizePart(
  question: string, title: string, group: SectionResult[], part: 1 | 2, model: string | null, context: string,
): Promise<string> {
  const body = group.map((s) => `### ${s.subQuestion}\n\n${s.findings.slice(0, 3200)}`).join("\n\n---\n\n");
  // Attached-document context only enters part 1 (exec summary + first sections)
  // to avoid duplicating it across both synthesis calls.
  const contextBlock = part === 1 && context
    ? `\n\nThe user attached these documents; weave in relevant details and reconcile them with the web findings:\n${context}`
    : "";
  const instruction = part === 1
    ? `Write the FIRST part of a comprehensive markdown research report. Begin with "# ${title}", then a brief executive summary, then in-depth sections (use ## headings) built from the findings below. Do not write a conclusion yet.`
    : "Write the SECOND part of the report: more in-depth sections (## headings) from the findings below, then a final \"## Conclusion\" that ties the whole report together. Do NOT repeat the title or the executive summary.";
  try {
    const resp = await chatCompletion(
      [
        { role: "system", content: SYNTH_SYSTEM },
        { role: "user", content: `Research question: ${question}\n\n${instruction}\n\nFindings:\n\n${body}${contextBlock}` },
      ],
      model ?? undefined,
      { temperature: 0.5, maxTokens: 3800, costContext: `deep-research:synthesis-${part}` },
    );
    if (resp.content.trim()) return resp.content;
  } catch (e) {
    logEvent("warn", "deep-research", `synthesis part ${part} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Per-part fallback: the raw agent findings for this half.
  return group.map((s) => `## ${s.subQuestion}\n\n${s.findings}`).join("\n\n");
}

async function synthesize(question: string, title: string, sections: SectionResult[], model: string | null, context: string): Promise<string> {
  if (sections.length === 0) return `# ${title}\n\n_No findings were produced._`;
  const mid = Math.ceil(sections.length / 2);
  const first = await synthesizePart(question, title, sections.slice(0, mid), 1, model, context);
  const second = await synthesizePart(question, title, sections.slice(mid), 2, model, context);
  return `${first}\n\n${second}`.trim();
}

export async function runDeepResearch(runId: string): Promise<void> {
  try {
    const run = await query<{ question: string; model: string | null; attachment_ids: string[] }>(
      "SELECT question, model, attachment_ids FROM deep_research_runs WHERE id = $1",
      [runId],
    );
    if (run.rows.length === 0) return;
    const { question, model } = run.rows[0];
    const context = await attachmentsContext(run.rows[0].attachment_ids ?? []);
    if (context) await progress(runId, `Using ${(run.rows[0].attachment_ids ?? []).length} attached document(s) as extra context.`);

    // 1. PLAN
    await progress(runId, "Planning: breaking your question into focused sub-questions.");
    const plan = await makePlan(question, model, context);
    await query(
      "UPDATE deep_research_runs SET status = 'researching', title = $2, plan = $3::jsonb, updated_at = NOW() WHERE id = $1",
      [runId, plan.title, JSON.stringify(plan.subQuestions)],
    );
    await progress(runId, `Dispatching ${plan.subQuestions.length} research agents in parallel.`);

    // 2. RESEARCH - bounded-parallel subagents.
    const sections: SectionResult[] = new Array(plan.subQuestions.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < plan.subQuestions.length) {
        const i = next++;
        const item = plan.subQuestions[i];
        await progress(runId, `Agent ${i + 1}: researching "${item.sub_question}"`);
        sections[i] = await runSubagent(runId, question, item, model);
        await progress(runId, `Agent ${i + 1}: done, ${sections[i].sourceCount} sources.`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(SUBAGENT_CONCURRENCY, plan.subQuestions.length) }, worker));

    // Globally number the cited sources and rewrite each section's [n] to match,
    // so the report can render inline citation bubbles that link to real URLs.
    const done = sections.filter(Boolean);
    const citations = buildCitations(done);

    const total = await query<{ n: number }>("SELECT count(*)::int AS n FROM deep_research_sources WHERE run_id = $1", [runId]);
    const sourcesCount = total.rows[0]?.n ?? 0;
    await query(
      "UPDATE deep_research_runs SET status = 'synthesizing', sections = $2::jsonb, sources_count = $3, citations = $4::jsonb, updated_at = NOW() WHERE id = $1",
      [runId, JSON.stringify(done), sourcesCount, JSON.stringify(citations)],
    );
    await progress(runId, `Synthesizing ${done.length} findings from ${sourcesCount} sources into one report.`);

    // 3. SYNTHESIZE
    const report = await synthesize(question, plan.title, done, model, context);
    await query(
      "UPDATE deep_research_runs SET status = 'done', report = $2, completed_at = NOW(), updated_at = NOW() WHERE id = $1",
      [runId, report],
    );
    await progress(runId, "Report complete.");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logEvent("error", "deep-research", `${runId} failed: ${msg}`);
    await query("UPDATE deep_research_runs SET status = 'error', error = $2, updated_at = NOW() WHERE id = $1", [runId, msg]).catch(() => {});
    await progress(runId, `Error: ${msg}`);
  }
}
