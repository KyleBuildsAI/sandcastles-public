/**
 * Deep Thought - a deliberation engine for the questions that matter.
 *
 * A single LLM call cannot reason for hours: providers cap thinking
 * budgets at a few minutes. What CAN reason for hours is a loop. This
 * engine treats the chosen duration as a MINIMUM, not a budget: it
 * deliberates in rounds, every call at maximum reasoning effort, and
 * once the minimum has been met a referee verdict decides each round
 * whether the thinking has genuinely converged or must continue - up
 * to a hard cap of twice the minimum, so a stuck deliberation cannot
 * burn tokens forever.
 *
 *   1. UNDERSTAND  - unpack what is REALLY being asked: the question
 *                    beneath the question, what a shallow answer would
 *                    look like (so it can be avoided), what would make
 *                    an answer genuinely satisfying.
 *   2. EXPLORE     - several independent passes, each thinking from a
 *                    deliberately different vantage point.
 *   3. DELIBERATE  - the long middle. Alternating critique / deepen
 *                    rounds: attack the current thinking for platitudes,
 *                    evasions and unearned conclusions, then rebuild it
 *                    deeper. After the minimum is met, a VERDICT pass
 *                    referees each round: COMPOSE when converged,
 *                    CONTINUE when specific unfinished business remains.
 *   4. COMPOSE     - one final pass writes the answer as a piece of
 *                    prose worth reading: substantial but bounded
 *                    (roughly 900-1400 words), written like a chapter
 *                    from a good book, not a report.
 *
 * Research tools: unless the session opts out, the understand / explore
 * / deepen passes carry a read-only toolset (web search, web fetch,
 * memory search, recall, datetime, sandboxed code execution) through
 * chatCompletion's tool loop, so the deliberation can verify facts and
 * pull the user's own history instead of reasoning from vibes. Every
 * tool call is journaled as a "research" entry. Side-effecting tools
 * (email, telegram, file writes) are deliberately excluded.
 *
 * Every step is checkpointed to deep_thought_sessions.journal - with
 * the model, reasoning effort, duration, tokens, and cost of each pass,
 * so the UI can show full technical specifications - and an API restart
 * resumes an unfinished session (resumeUnfinishedSessions below)
 * instead of losing hours of work.
 */
import { query } from "../db.js";
import { chatCompletion } from "../llm.js";
import { TOOL_DEFINITIONS, executeTool } from "../tools/registry.js";
import { getRelevantFacts } from "../memory/fact-search.js";
import { getCoreMemory } from "../memory/core-memory.js";
import { broadcastEvent } from "../websocket.js";
import { logEvent } from "../observability/logger.js";

// Runaway-spend guard: deliberation may run past the minimum while the
// referee says CONTINUE, but never past minimum * HARD_CAP_MULTIPLIER.
const HARD_CAP_MULTIPLIER = 2;
const EXPLORATION_ANGLES = 3;
// The working notes carried between rounds are bounded so late-round
// prompts stay well inside context limits during an hours-long run.
const NOTES_CAP = 24_000;
// Journal cap for a single research (tool) result - the model saw the
// full result in its own context; the journal keeps a readable record.
const RESEARCH_ENTRY_CAP = 1_600;

// Read-only research toolset. Deliberation gathers evidence and
// computes; it does not send email, post messages, or write files.
const RESEARCH_TOOL_NAMES = [
  "web_search",
  "web_fetch",
  "memory_search",
  "recall_search",
  "get_current_datetime",
  "code_execute",
] as const;

interface SessionRow {
  id: string;
  question: string;
  model: string | null;
  use_memory: boolean;
  use_tools: boolean;
  duration_minutes: number;
  status: string;
  phase: string;
  rounds_completed: number;
  journal: JournalEntry[];
  started_at: string | null;
}

interface JournalEntry {
  at: string;
  phase: string;
  kind: string;
  title: string;
  content: string;
  duration_ms?: number;
  tokens?: number;
  model?: string;
  effort?: string;
  cost_usd?: number;
  tool_calls?: number;
}

const PERSONAL_TONE =
  "You are thinking on behalf of one specific person about a question that matters to them personally. " +
  "This is not a request for a survey of viewpoints or a balanced essay for a general audience. " +
  "Think the way a wise, well-read friend who knows them would think: honestly, concretely, and with a willingness to actually take positions.";

const TOOLS_HINT =
  "\n\nYou have research tools: web search, web fetch, memory search, recall, current datetime, and sandboxed code execution. " +
  "Use them whenever a fact, number, date, source, or piece of this person's own history would sharpen the thinking - verified specifics beat plausible generalities. " +
  "Weave what you find into your notes and say where it came from.";

const UNDERSTAND_PROMPT =
  "Before any answering happens, map the question itself. Write your analysis in four short sections:\n" +
  "1. THE QUESTION BENEATH: what is this person really asking? What fear, hope, decision, or tension is likely underneath the literal words?\n" +
  "2. THE SHALLOW ANSWER: sketch, in a few sentences, the generic answer an assistant would give in thirty seconds. This is the answer to avoid. Name the platitudes it would contain.\n" +
  "3. WHAT WOULD SATISFY: what would an answer need to do, concretely, for this person to put it down feeling it was worth the wait? What must it not do?\n" +
  "4. LINES OF ATTACK: list 4-6 genuinely distinct directions worth thinking down, each in one sentence, ordered by promise.";

// NOTE the phrasing here is deliberate and verified: the earlier wording
// ("Do not write a final answer; produce raw thought material") made
// adaptive-thinking Claude models (Fable 5) return an EMPTY reply -
// they took "do not write an answer" literally and emitted nothing.
// The task must be framed as "your reply IS the exploration".
const EXPLORE_PROMPT = (angle: number, total: number): string =>
  `You are exploration pass ${angle} of ${total} inside a longer deliberation. Earlier passes (if any) are in the working notes; take a vantage point they have NOT taken. ` +
  "Pick one distinct line of attack from the analysis and follow it as far as it will go. The second and third steps of a thought are where the interesting material lives. " +
  "Be concrete: examples, mechanisms, lived texture, consequences. Take positions. It is fine to reach a dead end if you say so honestly. " +
  "Your reply must be the exploration itself, written out in full: 600-900 words of flowing exploratory prose. It is an intermediate working document for a later composer, not the final answer - but it must be fully written, visible text. An empty reply is a failure.";

// Appended to the system prompt on retry after a failed attempt. Guards
// against the adaptive-thinking empty-reply mode wherever it appears.
const EMPTY_REPLY_GUARD =
  "\n\nIMPORTANT: your visible reply must contain your full written response as plain text. An empty reply is a failure.";

const CRITIQUE_PROMPT =
  "You are now the harshest fair reader of the working notes so far. Your job is to find where the thinking is weakest:\n" +
  "- Platitudes and greeting-card sentiments wearing the costume of insight\n" +
  "- Claims that sound wise but assert nothing falsifiable or usable\n" +
  "- Evasions: places where the thinking flinched away from an uncomfortable conclusion\n" +
  "- Missing perspectives a genuinely thoughtful person would raise\n" +
  "- The single strongest idea so far, and why it is still underdeveloped\n" +
  "Be specific. Quote or paraphrase the offending passages. End with the 2-3 questions the next round of thinking must answer. 400-700 words.";

const DEEPEN_PROMPT =
  "Answer the critique. Take its hardest questions and think them through properly, at full depth. Where the critique exposed a platitude, replace it with something true and specific. Where it exposed an evasion, walk into the uncomfortable conclusion and examine it honestly. " +
  "You may discard earlier material that no longer survives scrutiny; say what you are discarding and why. " +
  "End with a short WHERE WE STAND section: the current best understanding, in a few honest sentences, including what remains genuinely unresolved. 600-900 words.";

const VERDICT_PROMPT =
  "You are the referee of this deliberation. The minimum thinking time has been met; your job is to decide whether MORE deliberation would materially improve the final answer, or whether the thinking has converged.\n" +
  "Converged means: the strongest ideas have survived critique, the hard questions have been walked into rather than around, and another round would mostly restate what already exists.\n" +
  "Not converged means: a named, specific gap remains - an unanswered critique, an unexplored angle that clearly matters, a conclusion still resting on an unexamined assumption.\n" +
  "The first line of your reply must be exactly 'VERDICT: COMPOSE' or 'VERDICT: CONTINUE'. " +
  "Then justify the verdict in 3-6 concrete sentences: for COMPOSE, name the decisive strengths; for CONTINUE, name the specific unfinished business the next round must address. Do not hedge between the two.";

const COMPOSE_PROMPT =
  "The deliberation is over. Now write the answer itself, and write it like a small book: mini chapters of real prose, each one owning a single line of thought.\n\n" +
  "STRUCTURE:\n" +
  "- Open with a short untitled passage (a paragraph or two) that meets the question honestly - not by restating it mechanically. Make clear, in passing, what this piece is actually about: the reader should know the territory before the first chapter begins.\n" +
  "- Then give EACH major line of thought that survived the deliberation its own mini chapter. One chapter = one idea taken seriously. Never let two distinct ideas share a chapter, and never smear them together into word soup - if two thoughts are both worth keeping, they are two chapters.\n" +
  "- Start every chapter with its title on its own line, formatted exactly as '## <title>'. Titles should be specific and evocative, like chapter names in a good book - never generic labels like 'Introduction', 'Analysis', or 'Conclusion'.\n" +
  "- Inside a chapter: continuous prose in real paragraphs. No bullet points, no numbered lists, no sub-headings.\n" +
  "- The final chapter must land the whole piece somewhere: the last paragraph commits, it does not trail off into 'ultimately, only you can decide.'\n" +
  "- Roughly 1000 to 1600 words in total, in 3 to 6 chapters. Substance over sprawl.\n\n" +
  "VOICE:\n" +
  "- Write to this one person, plainly and warmly, the way the best essayists write: concrete, unhurried, unafraid of a position.\n" +
  "- No assistant-speak. Never 'it's important to note', 'ultimately', 'at the end of the day', 'navigating', 'journey', or any sentence that could appear in anyone's answer to anything.\n" +
  "- Do not perform balance. Where the deliberation reached a view, commit to it. Where something is genuinely unresolved, say so once, precisely, without hedging everything else.\n" +
  "- Use the strongest specific material from the deliberation: the examples, mechanisms, and hard-won distinctions. The reader should feel the hours of thought in the density of the ideas, not in the length.\n\n" +
  "Write only the piece itself. No preamble, no overall title, no sign-off.";

// ---------------------------------------------------------------------------

async function loadSession(id: string): Promise<SessionRow | null> {
  const r = await query<SessionRow>(
    `SELECT id, question, model, use_memory, use_tools, duration_minutes, status,
            phase, rounds_completed, journal, started_at
       FROM deep_thought_sessions WHERE id = $1`,
    [id],
  );
  return r.rows[0] ?? null;
}

async function flags(id: string): Promise<{ wrap: boolean; cancel: boolean }> {
  const r = await query<{ wrap_requested: boolean; cancel_requested: boolean }>(
    "SELECT wrap_requested, cancel_requested FROM deep_thought_sessions WHERE id = $1",
    [id],
  );
  return { wrap: r.rows[0]?.wrap_requested ?? false, cancel: r.rows[0]?.cancel_requested ?? true };
}

async function journal(id: string, entry: Omit<JournalEntry, "at">): Promise<void> {
  const full: JournalEntry = { at: new Date().toISOString(), ...entry };
  await query(
    `UPDATE deep_thought_sessions
        SET journal = journal || $2::jsonb,
            tokens_used = tokens_used + $3,
            cost_usd = cost_usd + $4,
            updated_at = NOW()
      WHERE id = $1`,
    [id, JSON.stringify([full]), entry.tokens ?? 0, entry.cost_usd ?? 0],
  ).catch(() => {});
  broadcastEvent({
    type: "deep_thought_progress",
    task_id: id,
    data: { phase: entry.phase, kind: entry.kind, title: entry.title },
    timestamp: full.at,
  });
}

async function setPhase(id: string, phase: string, status?: string): Promise<void> {
  await query(
    `UPDATE deep_thought_sessions SET phase = $2, status = COALESCE($3, status), updated_at = NOW() WHERE id = $1`,
    [id, phase, status ?? null],
  );
}

/** Personal grounding: core memory + facts relevant to the question. */
async function personalContext(question: string): Promise<string> {
  const parts: string[] = [];
  try {
    const core = await getCoreMemory();
    if (core.length > 0) {
      parts.push("What is known about this person:\n" + core.map((c) => `- ${c.key}: ${c.value}`).join("\n"));
    }
  } catch { /* memory unavailable - think without it */ }
  try {
    const facts = await getRelevantFacts(question, null, 14);
    if (facts.length > 0) {
      parts.push("Remembered facts relevant to this question:\n" + facts.map((f) => `- ${f.subject} ${f.predicate} ${f.object}`).join("\n"));
    }
  } catch { /* same */ }
  return parts.join("\n\n").slice(0, 6000);
}

/**
 * Auto model resolution: when the user did not pin a model, Deep Thought
 * deserves the genuinely best thinker available. "Best" = the most
 * capable healthy frontier-tier model from a direct API provider
 * (OpenRouter mirrors are skipped so routing stays first-party), using
 * blended price as the capability proxy - flagships cost flagship money
 * - with recency as the tie-break. Returns null when the registry has
 * no candidate; the call then falls through to the system default.
 */
async function resolveBestFrontierModel(): Promise<{ name: string; released: string | null } | null> {
  const r = await query<{ name: string; release_date: string | Date | null }>(
    `SELECT name, release_date FROM model_registry
      WHERE enabled = true
        AND tier = 'frontier'
        AND name = litellm_model
        AND provider IN ('anthropic', 'openai', 'google', 'gemini', 'deepseek')
        AND (health_status IS NULL OR health_status = 'working')
      ORDER BY (health_status = 'working') DESC,
               (input_cost_per_million * 0.75 + output_cost_per_million * 0.25) DESC,
               release_date DESC NULLS LAST
      LIMIT 1`,
  ).catch(() => ({ rows: [] as Array<{ name: string; release_date: string | Date | null }> }));
  const row = r.rows[0];
  if (!row) return null;
  // pg returns DATE columns as JS Date objects; normalize to YYYY-MM-DD.
  const released = row.release_date instanceof Date
    ? row.release_date.toISOString().slice(0, 10)
    : typeof row.release_date === "string" ? row.release_date.slice(0, 10) : null;
  return { name: row.name, released };
}

interface ThinkResult {
  content: string;
  tokens: number;
  ms: number;
  model: string;
  effort: string;
  cost: number;
  toolCalls: number;
}

type ToolCallHandler = (name: string, args: Record<string, unknown>) => Promise<string>;

/**
 * One reasoning call with graceful degradation down an effort ladder
 * (default max, max, high). Hours-long runs must never die because one
 * call failed. Research tools ride through chatCompletion's own tool
 * loop when provided.
 */
async function think(
  session: SessionRow,
  system: string,
  user: string,
  costContext: string,
  opts?: {
    ladder?: Array<"max" | "high" | "medium">;
    tools?: Array<(typeof TOOL_DEFINITIONS)[string]>;
    onToolCall?: ToolCallHandler;
  },
): Promise<ThinkResult | null> {
  const attempts = opts?.ladder ?? (["max", "max", "high"] as Array<"max" | "high" | "medium">);
  let systemPrompt = system;
  for (let i = 0; i < attempts.length; i++) {
    const start = Date.now();
    try {
      const resp = await chatCompletion(
        [{ role: "system", content: systemPrompt }, { role: "user", content: user }],
        session.model ?? undefined,
        {
          reasoningEffort: attempts[i],
          costContext,
          tools: opts?.tools && opts.tools.length > 0 ? opts.tools : undefined,
          onToolCall: opts?.onToolCall,
        },
      );
      if (resp.content.trim()) {
        return {
          content: resp.content.trim(),
          tokens: resp.input_tokens + resp.output_tokens,
          ms: Date.now() - start,
          model: resp.model,
          effort: attempts[i],
          cost: resp.cost_usd,
          toolCalls: resp.tool_call_count,
        };
      }
    } catch (e) {
      logEvent("warn", "deep-thought", `${session.id} ${costContext} attempt ${i + 1} (${attempts[i]}) failed: ${e instanceof Error ? e.message : String(e)}`);
      // Harden the retry against the adaptive-thinking empty-reply mode:
      // an explicit "your reply must be visible text" line reliably
      // snaps the model out of it (verified against Fable 5).
      systemPrompt = system + EMPTY_REPLY_GUARD;
    }
  }
  return null;
}

/** Bounded working notes assembled from the journal for prompt context. */
function workingNotes(entries: JournalEntry[]): string {
  // Newest material matters most; walk backwards until the cap.
  const chunks: string[] = [];
  let total = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const block = `--- ${e.title} (${e.kind}) ---\n${e.content}`;
    total += block.length;
    chunks.unshift(block);
    if (total > NOTES_CAP) break;
  }
  return chunks.join("\n\n");
}

/** Human-readable journal title for a research (tool) call. */
function researchTitle(name: string, args: Record<string, unknown>): string {
  const detail =
    typeof args.query === "string" ? args.query
    : typeof args.url === "string" ? args.url
    : typeof args.code === "string" ? "(running code)"
    : "";
  return `Research: ${name}${detail ? ` - ${detail.slice(0, 80)}` : ""}`;
}

// ---------------------------------------------------------------------------

export async function runDeepThought(sessionId: string): Promise<void> {
  try {
    let session = await loadSession(sessionId);
    if (!session) return;
    if (session.status === "done" || session.status === "error" || session.status === "cancelled") return;

    // Fresh start vs resume: started_at anchors the wall clock so a
    // restart mid-run continues toward the ORIGINAL minimum and cap.
    if (!session.started_at) {
      await query("UPDATE deep_thought_sessions SET started_at = NOW(), updated_at = NOW() WHERE id = $1", [sessionId]);
      session = (await loadSession(sessionId))!;
    }
    const startedAt = new Date(session.started_at!).getTime();
    const minimumMs = session.duration_minutes * 60_000;
    const hardCapMs = minimumMs * HARD_CAP_MULTIPLIER;
    const elapsed = (): number => Date.now() - startedAt;

    const context = session.use_memory ? await personalContext(session.question) : "";
    const contextBlock = context ? `\n\nPERSONAL CONTEXT (use what is relevant, silently ignore what is not):\n${context}` : "";
    const questionBlock = `THE QUESTION:\n${session.question}${contextBlock}`;

    const entries: JournalEntry[] = [...(session.journal ?? [])];
    const hasEntry = (kind: string, title?: string): boolean =>
      entries.some((e) => e.kind === kind && (!title || e.title === title));
    const record = async (entry: Omit<JournalEntry, "at">): Promise<void> => {
      entries.push({ at: new Date().toISOString(), ...entry });
      await journal(sessionId, entry);
    };
    const recordThink = async (phase: string, kind: string, title: string, r: ThinkResult): Promise<void> =>
      record({ phase, kind, title, content: r.content, duration_ms: r.ms, tokens: r.tokens, model: r.model, effort: r.effort, cost_usd: r.cost, tool_calls: r.toolCalls || undefined });

    // Auto model: resolve once, persist to the row (so a resume after
    // restart keeps the same thinker), and journal the decision.
    if (!session.model) {
      const best = await resolveBestFrontierModel();
      if (best) {
        await query("UPDATE deep_thought_sessions SET model = $2, updated_at = NOW() WHERE id = $1", [sessionId, best.name]);
        session.model = best.name;
        if (!hasEntry("decision")) {
          await record({
            phase: "understanding", kind: "decision", title: `Model: ${best.name}`,
            content: `Chosen automatically as the most capable healthy frontier-tier model${best.released ? ` (released ${best.released})` : ""}. ` +
              "Every deliberation pass runs at maximum reasoning effort, degrading to high only if a call fails twice; referee verdicts run at high effort. " +
              (session.use_tools ? "Research tools are enabled for the understand, explore, and deepen passes." : "Research tools are disabled for this session."),
            model: best.name, effort: "max",
          });
        }
      }
    }

    // Research toolset: journaled through the shared registry with the
    // same bypassPermissions contract voice and workflows use (Deep
    // Thought has no assistant identity; starting a session with tools
    // enabled IS the user's authorization for this fixed read-only set).
    let currentPhase = "understanding";
    const toolDefs = session.use_tools
      ? RESEARCH_TOOL_NAMES.map((n) => TOOL_DEFINITIONS[n]).filter(Boolean)
      : [];
    const onToolCall: ToolCallHandler = async (name, args) => {
      const r = await executeTool(name, args, {
        assistantId: "system",
        workspaceDir: process.env.WORKSPACE_DIR ?? "/workspace",
        bypassPermissions: true,
      });
      const out = r.success ? (r.result || "Tool returned no result.") : `Error: ${r.error ?? "tool failed"}`;
      await record({
        phase: currentPhase, kind: "research", title: researchTitle(name, args),
        content: out.slice(0, RESEARCH_ENTRY_CAP), duration_ms: r.duration_ms,
      });
      return out;
    };
    const researchOpts = toolDefs.length > 0 ? { tools: toolDefs, onToolCall } : undefined;
    const toolsHint = toolDefs.length > 0 ? TOOLS_HINT : "";

    let stopReason: string | null = null;

    // 1. UNDERSTAND (skipped on resume if already journaled)
    if (!hasEntry("understanding")) {
      await setPhase(sessionId, "understanding", "thinking");
      const r = await think(session, `${PERSONAL_TONE}${toolsHint}\n\n${UNDERSTAND_PROMPT}`, questionBlock, "deep-thought:understand", researchOpts);
      if (!r) throw new Error("The understanding pass failed repeatedly; check model availability.");
      await recordThink("understanding", "understanding", "Mapping the question", r);
    }

    // 2. EXPLORE
    currentPhase = "exploration";
    await setPhase(sessionId, "exploration");
    for (let angle = 1; angle <= EXPLORATION_ANGLES; angle++) {
      const title = `Exploration ${angle} of ${EXPLORATION_ANGLES}`;
      if (hasEntry("exploration", title)) continue;
      const f = await flags(sessionId);
      if (f.cancel) { await markCancelled(sessionId, "exploration"); return; }
      if (f.wrap) { stopReason = "finish_requested"; break; }
      const r = await think(
        session,
        `${PERSONAL_TONE}${toolsHint}\n\n${EXPLORE_PROMPT(angle, EXPLORATION_ANGLES)}`,
        `${questionBlock}\n\nWORKING NOTES SO FAR:\n${workingNotes(entries)}`,
        "deep-thought:explore",
        researchOpts,
      );
      if (r) await recordThink("exploration", "exploration", title, r);
    }

    // 3. DELIBERATE - the long middle. Critique/deepen rounds run until
    // the referee says the thinking converged (only consulted after the
    // minimum), the user asks to wrap, or the hard cap lands.
    currentPhase = "deliberation";
    await setPhase(sessionId, "deliberation");
    let round = session.rounds_completed;
    while (stopReason === null) {
      const f = await flags(sessionId);
      if (f.cancel) { await markCancelled(sessionId, "deliberation"); return; }
      if (f.wrap) { stopReason = "finish_requested"; break; }
      if (elapsed() >= hardCapMs) { stopReason = "time_cap_reached"; break; }
      round += 1;

      const critique = await think(
        session,
        `${PERSONAL_TONE}\n\n${CRITIQUE_PROMPT}`,
        `${questionBlock}\n\nWORKING NOTES SO FAR:\n${workingNotes(entries)}`,
        "deep-thought:critique",
      );
      if (critique) await recordThink("deliberation", "critique", `Round ${round}: critique`, critique);

      const f2 = await flags(sessionId);
      if (f2.cancel) { await markCancelled(sessionId, "deliberation"); return; }
      let deepen: ThinkResult | null = null;
      if (!f2.wrap) {
        deepen = await think(
          session,
          `${PERSONAL_TONE}${toolsHint}\n\n${DEEPEN_PROMPT}`,
          `${questionBlock}\n\nWORKING NOTES SO FAR:\n${workingNotes(entries)}\n\nTHE CRITIQUE TO ANSWER:\n${critique?.content ?? "(the critique pass failed; deepen the weakest part of the notes instead)"}`,
          "deep-thought:deepen",
          researchOpts,
        );
        if (deepen) await recordThink("deliberation", "deepening", `Round ${round}: deeper`, deepen);
      }

      await query("UPDATE deep_thought_sessions SET rounds_completed = $2, updated_at = NOW() WHERE id = $1", [sessionId, round]);
      // If both halves of a round produced nothing, something is wrong
      // upstream; stop burning money and compose from what exists.
      if (!critique && !deepen) { stopReason = "stalled"; break; }

      // The referee is only consulted once the minimum has been met -
      // before that, deliberation continues unconditionally. A failed
      // verdict pass keeps deliberating (fail toward more thinking).
      if (elapsed() >= minimumMs) {
        const verdict = await think(
          session,
          `${PERSONAL_TONE}\n\n${VERDICT_PROMPT}`,
          `${questionBlock}\n\nWORKING NOTES SO FAR:\n${workingNotes(entries)}`,
          "deep-thought:verdict",
          { ladder: ["high", "medium"] },
        );
        if (verdict) {
          const shouldCompose = /^\s*VERDICT:\s*COMPOSE/i.test(verdict.content);
          await recordThink(
            "deliberation", "verdict",
            `Round ${round}: verdict - ${shouldCompose ? "ready to compose" : "keep thinking"}`,
            verdict,
          );
          if (shouldCompose) { stopReason = "converged"; break; }
        }
      }
    }

    // 4. COMPOSE
    currentPhase = "composition";
    await setPhase(sessionId, "composition", "composing");
    const compose = await think(
      session,
      `${PERSONAL_TONE}\n\n${COMPOSE_PROMPT}`,
      `${questionBlock}\n\nTHE FULL DELIBERATION (your working notes, critiques, and conclusions):\n${workingNotes(entries)}`,
      "deep-thought:compose",
    );
    if (!compose) throw new Error("Composition failed repeatedly after deliberation completed. The journal is preserved; use 'Finish now' to retry.");

    await recordThink("composition", "composition", "The answer", { ...compose, content: "(composed)" });
    await query(
      `UPDATE deep_thought_sessions
          SET status = 'done', phase = 'composition', answer = $2, stop_reason = $3,
              completed_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [sessionId, compose.content, stopReason ?? "converged"],
    );
    broadcastEvent({
      type: "deep_thought_complete",
      task_id: sessionId,
      data: { question: session.question.slice(0, 120) },
      timestamp: new Date().toISOString(),
    });
    logEvent("info", "deep-thought", `${sessionId} completed after ${round} rounds (${stopReason ?? "converged"})`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logEvent("error", "deep-thought", `${sessionId} failed: ${msg}`);
    await query(
      "UPDATE deep_thought_sessions SET status = 'error', error = $2, updated_at = NOW() WHERE id = $1",
      [sessionId, msg],
    ).catch(() => {});
  }
}

async function markCancelled(sessionId: string, phase: string): Promise<void> {
  await query(
    "UPDATE deep_thought_sessions SET status = 'cancelled', phase = $2, stop_reason = 'cancelled', updated_at = NOW() WHERE id = $1",
    [sessionId, phase],
  );
}

/**
 * Called once at API boot: any session that was mid-flight when the
 * process died picks up where the journal left off. Hours of paid
 * deliberation must survive a deploy.
 */
export function resumeUnfinishedSessions(): void {
  void (async () => {
    const r = await query<{ id: string }>(
      "SELECT id FROM deep_thought_sessions WHERE status IN ('thinking', 'composing')",
    ).catch(() => ({ rows: [] as Array<{ id: string }> }));
    for (const row of r.rows) {
      logEvent("info", "deep-thought", `resuming session ${row.id} after restart`);
      void runDeepThought(row.id).catch((e) => logEvent("error", "deep-thought", `resume ${row.id} crashed: ${e}`));
    }
  })();
}
