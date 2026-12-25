/**
 * Synthesizer routes - list / get / approve / reject candidates the
 * synthesizer agent has produced. Mirrors AutoSkill's candidate-routes
 * shape.
 *
 * Workflow candidates (Phase 1):
 *   GET    /v1/synthesizer/candidates              list pending
 *   GET    /v1/synthesizer/candidates/:id          get one
 *   POST   /v1/synthesizer/candidates/:id/approve  approve → workflow row
 *   POST   /v1/synthesizer/candidates/:id/reject   reject with reason
 *
 * Project candidates (Phase 3):
 *   GET    /v1/synthesizer/project-candidates              list pending
 *   GET    /v1/synthesizer/project-candidates/:id          get one
 *   POST   /v1/synthesizer/project-candidates/:id/approve  approve → projects row + cascade-approve children
 *   POST   /v1/synthesizer/project-candidates/:id/reject   reject with reason
 */
import { Router } from "express";
import {
  listPendingCandidates,
  getWorkflowCandidate,
  approveWorkflowCandidate,
  rejectWorkflowCandidate,
} from "../lib/synthesizer/draft.js";
// Type-only (erased at runtime, so it doesn't affect the routes test's mocks).
// The runtime deps for /generate are imported dynamically inside the handler,
// mirroring the synthesizer_* tool dispatchers.
import type { MockNode, MockEdge, MockResult } from "../lib/synthesizer/mock.js";
import {
  listPendingProjectCandidates,
  getProjectCandidate,
  approveProjectCandidate,
  rejectProjectCandidate,
} from "../lib/synthesizer/project-draft.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();

const CANDIDATE_STATUS_MAP: Record<string, string> = {
  pending: "pending_approval",
  approved: "approved",
  rejected: "rejected",
  edited: "edited",
  all: "all",
};

router.get("/v1/synthesizer/candidates", async (req, res) => {
  const status = CANDIDATE_STATUS_MAP[(req.query.status as string) ?? "pending"] ?? "pending_approval";
  try {
    const rows = await listPendingCandidates(status);
    res.json({ candidates: rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/synthesizer/candidates/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  try {
    const row = await getWorkflowCandidate(req.params.id);
    if (!row) { res.status(404).json({ error: "Candidate not found" }); return; }
    res.json({ candidate: row });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/synthesizer/candidates/:id/approve", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  try {
    const out = await approveWorkflowCandidate(req.params.id);
    res.json({ approved: true, workflow_id: out.workflow_id });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/synthesizer/candidates/:id/reject", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const body = (req.body ?? {}) as { reason?: string };
  try {
    await rejectWorkflowCandidate(req.params.id, body.reason);
    res.json({ rejected: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Reflect (Phase 5) ────────────────────────────────────────────
//
// Ask the synthesizer to critique its own draft before approval. The
// LLM is given the candidate's source prompt + summary + graph (or
// scaffold) and asked to flag concerns: cost, coverage, missing
// safety rails, brittle assumptions. Read-only - no candidate state
// changes here.

import { chatCompletion } from "../lib/llm.js";

router.post("/v1/synthesizer/candidates/:id/reflect", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const body = (req.body ?? {}) as { kind?: string };
  const kind = body.kind === "project" ? "project" : "workflow";
  try {
    const cand = kind === "project"
      ? await getProjectCandidate(req.params.id)
      : await getWorkflowCandidate(req.params.id);
    if (!cand) { res.status(404).json({ error: "Candidate not found" }); return; }

    const system = `You are the SandCastles Synthesizer Agent. The user is reviewing a draft you produced. ` +
      `Critique the draft honestly. Be specific. Surface concerns the approval gate should know about: ` +
      `topology issues, missing safety rails, costly LLM nodes, brittle assumptions, ambiguity in the source ` +
      `prompt that you guessed at. Be brief: 4-8 bullet points, no preamble. End with one line: ` +
      `"Recommendation: <approve | edit | reject> - <one sentence>".`;
    const user = JSON.stringify({
      kind,
      source_prompt: cand.source_prompt,
      summary: cand.summary,
      proposed_name: cand.proposed_name,
      ...(kind === "workflow"
        ? { nodes: (cand as { nodes?: unknown }).nodes, edges: (cand as { edges?: unknown }).edges }
        : {
            goals: (cand as { proposed_goals?: unknown }).proposed_goals,
            memory_seed: (cand as { memory_seed?: unknown }).memory_seed,
            child_workflow_count: ((cand as { child_workflow_candidate_ids?: unknown[] }).child_workflow_candidate_ids ?? []).length,
            recommended_skills: (cand as { recommended_skill_slugs?: unknown }).recommended_skill_slugs,
            folder_path: (cand as { proposed_folder_path?: unknown }).proposed_folder_path,
          }),
      gap_report: (cand as { gap_report?: unknown }).gap_report,
    }, null, 2);

    const r = await chatCompletion(
      [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      "claude-sonnet-4-6",
      { costContext: `synthesizer-reflect:${req.params.id}`, maxTokens: 800, temperature: 0.3 },
    );
    res.json({ critique: r.content, model: r.model, cost_usd: r.cost_usd });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Project candidates (Phase 3) ─────────────────────────────────

router.get("/v1/synthesizer/project-candidates", async (_req, res) => {
  try {
    const rows = await listPendingProjectCandidates();
    res.json({ candidates: rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/synthesizer/project-candidates/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  try {
    const row = await getProjectCandidate(req.params.id);
    if (!row) { res.status(404).json({ error: "Project candidate not found" }); return; }
    res.json({ candidate: row });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/synthesizer/project-candidates/:id/approve", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  try {
    const out = await approveProjectCandidate(req.params.id);
    res.json({ approved: true, project_id: out.project_id, approved_workflow_ids: out.approved_workflow_ids });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/synthesizer/project-candidates/:id/reject", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  const body = (req.body ?? {}) as { reason?: string };
  try {
    await rejectProjectCandidate(req.params.id, body.reason);
    res.json({ rejected: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Generate (page-triggered one-shot synthesis) ─────────────────
//
// The chat agent could already draft workflows via the synthesizer_* tools,
// but the Synthesizer PAGE was review-only - you had to leave for chat to
// produce anything, so the queue mostly sat empty. This endpoint runs the
// same pipeline server-side from one natural-language prompt: enumerate the
// live palette, ask an LLM to compose a graph using ONLY real slugs,
// mock-execute it (topology + slug resolution), fold any unresolved slugs
// into the gap report, and save it as a pending candidate for the gate.

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || `draft-${Date.now().toString(36)}`;
}

function numOrNull(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function generateSystemPrompt(palette: string): string {
  return `You are the SandCastles Synthesizer Agent. Compose a WORKFLOW GRAPH that accomplishes the user's task using ONLY the building blocks in the palette below. Never invent slugs.

${palette}

A workflow is a directed graph of nodes + edges (React Flow shape):
- node: { "id": "<short-unique>", "type": "trigger|model|assistant|agent|tool|mcp|skill|output|logic|io", "position": {"x":<num>,"y":<num>}, "data": { ... } }
  - Exactly ONE "trigger" node (data.mode "manual") and at least one "output" node.
  - assistant/agent/tool/mcp/skill/model nodes MUST set data.entitySlug to a real slug from the palette.
  - model node data: { "label", "entitySlug": "<model slug>", "system": "<instruction>", "input": "<prompt, may use {{ vars[\\"<nodeId>\\"].text }}>" }.
  - output node data: { "label":"Output", "destination":"return", "format":"txt|md|json", "source_data":"{{ vars[\\"<nodeId>\\"].text }}" }.
  - logic:condition needs data.subtype "condition" plus two edges with sourceHandle "true" and "false".
- edge: { "id":"<unique>", "source":"<nodeId>", "target":"<nodeId>", "sourceHandle": null|"true"|"false" }.
- Lay nodes left-to-right (x increments of ~250).
If the task needs a capability the palette lacks, add it to gap_report instead of inventing a slug.

Reply with ONLY JSON, no prose, no code fences:
{"proposed_name":"<Title Case>","proposed_slug":"<kebab>","summary":"<one sentence>","proposed_description":"<2-3 sentences>","nodes":[...],"edges":[...],"estimated_cost_min_usd":<number>,"estimated_cost_max_usd":<number>,"estimated_duration_seconds":<number>,"gap_report":[{"description":"<what's missing>","desired_kind":"skill|tool|mcp|agent|model"}]}`;
}

router.post("/v1/synthesizer/generate", async (req, res) => {
  const body = (req.body ?? {}) as { prompt?: string; model?: string; mock?: boolean };
  if (typeof body.prompt !== "string" || body.prompt.trim().length < 3 || body.prompt.length > 4000) {
    res.status(400).json({ error: "prompt is required (3-4000 chars)" });
    return;
  }
  const model = typeof body.model === "string" && body.model.length > 0 ? body.model : "claude-sonnet-4-6";
  try {
    const { enumeratePalette, formatPaletteForPrompt } = await import("../lib/synthesizer/discovery.js");
    const { mockExecuteWorkflow } = await import("../lib/synthesizer/mock.js");
    const { saveWorkflowCandidate } = await import("../lib/synthesizer/draft.js");
    const snap = await enumeratePalette();
    const palette = formatPaletteForPrompt(snap);

    const r = await chatCompletion(
      [
        { role: "system", content: generateSystemPrompt(palette) },
        { role: "user", content: body.prompt.trim() },
      ],
      model,
      { costContext: "synthesizer-generate", maxTokens: 3500, temperature: 0.4 },
    );

    // The prompt asks for raw JSON; be tolerant of code fences or surrounding
    // prose by extracting the outermost {...}. (We avoid jsonMode because it
    // relies on assistant-message prefill that some model groups reject.)
    let parsed: Record<string, unknown>;
    try {
      const fenced = r.content.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
      const start = fenced.indexOf("{");
      const end = fenced.lastIndexOf("}");
      parsed = JSON.parse(start >= 0 && end > start ? fenced.slice(start, end + 1) : fenced);
    } catch {
      res.status(502).json({ error: "The model did not return valid workflow JSON. Try rephrasing or a different model." });
      return;
    }

    const nodes = Array.isArray(parsed.nodes) ? (parsed.nodes as MockNode[]) : [];
    const edges = Array.isArray(parsed.edges) ? (parsed.edges as MockEdge[]) : [];
    if (nodes.length === 0) {
      res.status(502).json({ error: "The model produced an empty graph. Try a more specific task." });
      return;
    }

    // Mock-execute (topology + slug resolution) unless explicitly skipped.
    let mock: MockResult | null = null;
    if (body.mock !== false) {
      try { mock = await mockExecuteWorkflow(nodes, edges); } catch { mock = null; }
    }

    // Fold unresolved slugs (the LLM hallucinating a building block) into gaps.
    const gapReport: unknown[] = Array.isArray(parsed.gap_report) ? [...(parsed.gap_report as unknown[])] : [];
    for (const u of mock?.unresolved_slugs ?? []) {
      gapReport.push({ description: `Referenced ${u.kind} "${u.slug}" (node ${u.node_id}) does not exist`, desired_kind: u.kind });
    }

    const name = typeof parsed.proposed_name === "string" && parsed.proposed_name ? parsed.proposed_name : "Untitled workflow";
    const out = await saveWorkflowCandidate({
      source_prompt: body.prompt.trim(),
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      proposed_name: name,
      proposed_slug: typeof parsed.proposed_slug === "string" && parsed.proposed_slug ? slugify(parsed.proposed_slug) : slugify(name),
      proposed_description: typeof parsed.proposed_description === "string" ? parsed.proposed_description : null,
      nodes,
      edges,
      estimated_cost_min_usd: numOrNull(parsed.estimated_cost_min_usd),
      estimated_cost_max_usd: numOrNull(parsed.estimated_cost_max_usd),
      estimated_duration_seconds: numOrNull(parsed.estimated_duration_seconds),
      gap_report: gapReport,
      mock_execution_passed: mock ? mock.passed : null,
      mock_execution_output: mock,
    });

    res.json({
      candidate_id: out.candidate_id,
      mock_passed: mock?.passed ?? null,
      mock_error_count: mock?.errors?.length ?? 0,
      gap_count: gapReport.length,
      model: r.model,
      cost_usd: r.cost_usd,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
