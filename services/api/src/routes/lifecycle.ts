/**
 * Chapter 30 - five-phase task lifecycle API surface.
 *
 * Three endpoints:
 *   POST /v1/tasks/:id/clarification/answer
 *   GET  /v1/tasks/:id/plan-card
 *   POST /v1/tasks/:id/plan-card/respond
 *
 * WS events emitted from this layer (snake_case per discovery §9):
 *   task_phase_changed
 *   clarification_questions_ready  (when next round is needed)
 *   plan_card_ready                (already fired from plan-card.ts)
 *
 * Auth: applied globally in index.ts; no per-router middleware.
 */
import { Router } from "express"
import { query } from "../lib/db.js"
import { broadcastEvent } from "../lib/websocket.js"
import { logEvent } from "../lib/observability/logger.js"
import { UUID_REGEX } from "../lib/validation.js"
import { runClarificationPass } from "../lib/orchestrator/clarification.js"
import { resolvePlanCard } from "../lib/orchestrator/plan-card.js"
import { setTaskPhase } from "../lib/lifecycle.js"

const router = Router()

// ── POST /v1/tasks/:id/clarification/answer ────────────────────────────────
//
// Body: { roundId: uuid, answers: [{ questionId, value }] }
//
// 1. Stores the user's answers on the matching clarification_rounds row.
// 2. Re-runs the Clarification Pass with the answers as prevAnswers.
// 3. If the new result still needs clarification, persists round 2 and
//    broadcasts clarification_questions_ready. If confidence is now
//    above threshold (or the 2-round cap fired), broadcasts
//    task_phase_changed → 'plan' so the caller knows to advance.
router.post("/v1/tasks/:id/clarification/answer", async (req, res) => {
  const taskId = req.params.id
  if (!UUID_REGEX.test(taskId)) {
    res.status(400).json({ error: "invalid task id" })
    return
  }
  const { roundId, answers } = req.body as {
    roundId?: string
    answers?: Array<{ questionId: string; value: string }>
  }
  if (!roundId || !UUID_REGEX.test(roundId)) {
    res.status(400).json({ error: "roundId (uuid) is required" })
    return
  }
  if (!Array.isArray(answers) || answers.length === 0) {
    res.status(400).json({ error: "answers must be a non-empty array" })
    return
  }

  try {
    // 1. Pull the round + the original questions JSON
    const roundRow = await query<{
      task_id: string
      round_number: number
      questions: Array<{ id: string; question: string; options: unknown; answer: string | null }>
    }>(
      `SELECT task_id, round_number, questions
         FROM clarification_rounds WHERE id = $1`,
      [roundId],
    )
    if (roundRow.rows.length === 0) {
      res.status(404).json({ error: "clarification round not found" })
      return
    }
    const round = roundRow.rows[0]
    if (round.task_id !== taskId) {
      res.status(400).json({ error: "round does not belong to task" })
      return
    }

    // 2. Merge answers into the questions array
    const answerMap = new Map(answers.map((a) => [a.questionId, a.value]))
    const updatedQuestions = round.questions.map((q) => ({
      ...q,
      answer: answerMap.get(q.id) ?? q.answer,
    }))
    await query(
      "UPDATE clarification_rounds SET questions = $1::jsonb WHERE id = $2",
      [JSON.stringify(updatedQuestions), roundId],
    )

    // 3. Pull the original prompt + project + privacy from the task row
    const taskRow = await query<{
      input_message: string
      project_id: string | null
      lifecycle_phase: string
    }>(
      "SELECT input_message, project_id, lifecycle_phase FROM tasks WHERE id = $1",
      [taskId],
    )
    if (taskRow.rows.length === 0) {
      res.status(404).json({ error: "task not found" })
      return
    }

    // 4. Re-run the Clarification Pass with the answers as context
    const prevAnswers = updatedQuestions
      .filter((q) => q.answer !== null && q.answer.length > 0)
      .map((q) => ({ question: q.question, answer: q.answer as string }))
    const result = await runClarificationPass(
      {
        prompt: taskRow.rows[0].input_message,
        taskId,
        projectId: taskRow.rows[0].project_id,
      },
      prevAnswers,
    )

    // 5. If we're proceeding to plan, advance lifecycle and emit the
    //    task_phase_changed event. Plan-card generation kicks off
    //    elsewhere (the worker / orchestrator owns that handoff).
    if (result.shouldProceedToPlan) {
      // setTaskPhase advances lifecycle_phase AND status atomically
      // and emits the task_phase_changed WS event in one call.
      await setTaskPhase(taskId, "plan", {
        oldPhase: "clarify",
        extraEventData: {
          best_effort_low_confidence: !!result.bestEffortLowConfidence,
          confidence: result.confidence,
        },
      })
    } else if (result.questions) {
      // Round 2 is needed. Find its row id by (task_id, round_number).
      const r2 = await query<{ id: string }>(
        "SELECT id FROM clarification_rounds WHERE task_id = $1 AND round_number = $2",
        [taskId, result.roundNumber],
      )
      const newRoundId = r2.rows[0]?.id
      broadcastEvent({
        type: "clarification_questions_ready",
        task_id: taskId,
        data: {
          roundId: newRoundId,
          roundNumber: result.roundNumber,
          questions: result.questions,
          confidence: result.confidence,
        },
        timestamp: new Date().toISOString(),
      })
    }

    res.json({
      taskId,
      result,
    })
  } catch (err) {
    logEvent("error", "lifecycle", `clarification answer failed: ${err instanceof Error ? err.message : String(err)}`, { taskId })
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

// ── GET /v1/tasks/:id/plan-card ────────────────────────────────────────────
router.get("/v1/tasks/:id/plan-card", async (req, res) => {
  const taskId = req.params.id
  if (!UUID_REGEX.test(taskId)) {
    res.status(400).json({ error: "invalid task id" })
    return
  }
  try {
    const r = await query<{
      id: string
      summary: string
      steps: unknown
      estimated_cost_min: string
      estimated_cost_max: string
      estimated_duration_seconds_min: number
      estimated_duration_seconds_max: number
      external_resources: unknown
      sensitive_operations: unknown
      output_format: string
      status: string
      approved_at: string | null
      created_at: string
      updated_at: string
    }>(
      `SELECT id, summary, steps, estimated_cost_min, estimated_cost_max,
              estimated_duration_seconds_min, estimated_duration_seconds_max,
              external_resources, sensitive_operations, output_format, status,
              approved_at, created_at, updated_at
         FROM plan_cards
        WHERE task_id = $1
        ORDER BY created_at DESC`,
      [taskId],
    )
    if (r.rows.length === 0) {
      res.status(404).json({ error: "no plan card for this task" })
      return
    }
    // The CURRENT card is the most recent one. Return that as the
    // canonical plan_card AND the full history for audit/rewind UIs.
    res.json({
      plan_card: r.rows[0],
      history: r.rows,
    })
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

// ── POST /v1/tasks/:id/plan-card/respond ───────────────────────────────────
//
// Body: { action: 'approved' | 'edited' | 'restarted' | 'rejected',
//         edits?: [...] }
//
// Resolves the user's response via the orchestrator/plan-card module
// (which handles all four state transitions) AND emits the
// task_phase_changed event so the dashboard advances.
router.post("/v1/tasks/:id/plan-card/respond", async (req, res) => {
  const taskId = req.params.id
  if (!UUID_REGEX.test(taskId)) {
    res.status(400).json({ error: "invalid task id" })
    return
  }
  const { action, edits } = req.body as {
    action?: "approved" | "edited" | "restarted" | "rejected"
    edits?: Array<{ target: string; change: string }>
  }
  if (!action || !["approved", "edited", "restarted", "rejected"].includes(action)) {
    res.status(400).json({ error: "action must be approved | edited | restarted | rejected" })
    return
  }

  try {
    // Find the current pending_approval card.
    const r = await query<{ id: string; status: string }>(
      `SELECT id, status FROM plan_cards
        WHERE task_id = $1 AND status = 'pending_approval'
        ORDER BY created_at DESC LIMIT 1`,
      [taskId],
    )
    if (r.rows.length === 0) {
      res.status(404).json({ error: "no pending plan card for this task" })
      return
    }
    const planCardId = r.rows[0].id

    const updated = await resolvePlanCard(taskId, planCardId, { action, edits })

    // Emit phase-changed for whichever transition we just made.
    const newPhase = action === "approved"  ? "execute"
                  : action === "rejected"   ? "cancelled"
                  : action === "restarted"  ? "intake"
                  : "plan" // edited → re-plan
    broadcastEvent({
      type: "task_phase_changed",
      task_id: taskId,
      data: {
        oldPhase: "approve",
        newPhase,
        plan_card_id: planCardId,
        action,
      },
      timestamp: new Date().toISOString(),
    })

    res.json({ plan_card: updated })
  } catch (err) {
    logEvent("error", "lifecycle", `plan-card respond failed: ${err instanceof Error ? err.message : String(err)}`, { taskId })
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

export default router
