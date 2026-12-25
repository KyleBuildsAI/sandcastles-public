/**
 * Schedules contracts — shared payload shapes for /v1/schedules (the engine
 * under Scheduled Tasks and Loops). Dashboard pages import these types instead
 * of re-declaring per-page interfaces (Schedules.tsx `Schedule`, Loops.tsx
 * `LoopRow` were two hand-rolled copies of this same row).
 */
import { z } from "zod";

export const ScheduleRow = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  cron: z.string(),
  timezone: z.string(),
  prompt: z.string().nullable(),
  workflow_id: z.string().nullable(),
  widget_id: z.string().nullable(),
  assistant_id: z.string().nullable(),
  project_id: z.string().nullable(),
  conversation_id: z.string().nullable(),
  enabled: z.boolean(),
  last_run_at: z.string().nullable(),
  next_run_at: z.string().nullable(),
  run_count: z.number().int(),
  created_at: z.string(),
});

export const ScheduleCreateRequest = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  cron: z.string().min(9).max(100),
  timezone: z.string().min(1).max(64),
  prompt: z.string().min(1).optional(),
  workflow_id: z.uuid().optional(),
  widget_id: z.uuid().optional(),
  assistant_id: z.uuid().optional(),
  project_id: z.uuid().optional(),
  enabled: z.boolean().optional().default(true),
});

export const GenerateFromPromptRequest = z.object({
  description: z.string().min(1).max(4000),
  model: z.string().max(100).optional(),
  default_timezone: z.string().max(64).optional(),
});

export type ScheduleRowT = z.infer<typeof ScheduleRow>;
export type ScheduleCreateRequestT = z.infer<typeof ScheduleCreateRequest>;
export type GenerateFromPromptRequestT = z.infer<typeof GenerateFromPromptRequest>;
