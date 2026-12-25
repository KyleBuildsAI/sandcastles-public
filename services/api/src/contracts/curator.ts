/**
 * Curator contracts — the single source of truth for Curator payload shapes.
 *
 * The API validates request bodies against these schemas (lib/validate.ts);
 * the dashboard imports the inferred types (type-only, via the @contracts
 * tsconfig path) instead of re-declaring its own interfaces. One definition,
 * both sides, no drift.
 */
import { z } from "zod";

// ── Requests ────────────────────────────────────────────────────────────────
export const CuratorScanRequest = z.object({
  apply: z.boolean().optional().default(false),
});

export const CuratorApplyRequest = z.object({
  conversation_id: z.uuid(),
  project_id: z.uuid(),
  reason: z.string().max(500).optional(),
  confidence: z.number().min(0).max(1).optional(),
});

export const CuratorConfigUpdate = z
  .object({
    enabled: z.boolean().optional(),
    auto_apply: z.boolean().optional(),
    confidence_threshold: z.number().min(0).max(1).optional(),
    interval_hours: z.number().int().min(1).max(168).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "no updatable fields (enabled, auto_apply, confidence_threshold, interval_hours)",
  });

// ── Responses / shared shapes ───────────────────────────────────────────────
export const CuratorConfig = z.object({
  enabled: z.boolean(),
  auto_apply: z.boolean(),
  confidence_threshold: z.number(),
  interval_hours: z.number().int(),
  last_scan_at: z.string().nullable(),
});

export const CuratorSuggestion = z.object({
  conversation_id: z.string(),
  title: z.string().nullable(),
  to_project_id: z.string().nullable(),
  to_project_name: z.string().nullable(),
  to_project_slug: z.string().nullable(),
  confidence: z.number(),
  reason: z.string(),
  applied: z.boolean(),
});

export const CuratorScanResult = z.object({
  suggestions: z.array(CuratorSuggestion),
  applied: z.number().int(),
  scanned: z.number().int(),
  folders: z.number().int(),
});

export const CuratorLogEntry = z.object({
  id: z.string(),
  conversation_id: z.string(),
  conversation_title: z.string().nullable(),
  to_project_name: z.string().nullable(),
  confidence: z.number().nullable(),
  reason: z.string().nullable(),
  auto: z.boolean(),
  created_at: z.string(),
});

export const CuratorStatus = z.object({
  counts: z.object({
    total: z.number().int(),
    filed: z.number().int(),
    unfiled: z.number().int(),
    folders: z.number().int(),
  }),
  config: CuratorConfig,
  log: z.array(CuratorLogEntry),
});

// Inferred types — what the dashboard/CLI import.
export type CuratorScanRequestT = z.infer<typeof CuratorScanRequest>;
export type CuratorApplyRequestT = z.infer<typeof CuratorApplyRequest>;
export type CuratorConfigUpdateT = z.infer<typeof CuratorConfigUpdate>;
export type CuratorConfigT = z.infer<typeof CuratorConfig>;
export type CuratorSuggestionT = z.infer<typeof CuratorSuggestion>;
export type CuratorScanResultT = z.infer<typeof CuratorScanResult>;
export type CuratorLogEntryT = z.infer<typeof CuratorLogEntry>;
export type CuratorStatusT = z.infer<typeof CuratorStatus>;
