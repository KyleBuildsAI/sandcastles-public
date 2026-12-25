import { z } from "zod";

export const VoiceTurnRequest = z.object({
  trace_id: z.string().uuid().optional(),
  text: z.string().trim().min(1).max(4000),
  source: z.enum(["ha", "iphone", "dashboard"]),
  session_id: z.string().trim().min(1).max(128).optional(),
  /** The speech recognizer was unsure of these words (set by the bridge from its confidence). */
  low_confidence: z.boolean().optional(),
}).strict();

export type VoiceTurnInput = z.infer<typeof VoiceTurnRequest>;

export const VoiceConfirmRequest = z.object({
  confirm_token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  approve: z.boolean(),
  source: z.enum(["ha", "iphone", "dashboard"]),
  session_id: z.string().trim().min(1).max(128),
}).strict();
export type VoiceConfirmInput = z.infer<typeof VoiceConfirmRequest>;

export const VoiceDecision = z.object({
  intent: z.enum(["answer", "job", "action", "clarify", "search"]),
  target_project: z.string().trim().min(1).max(160).nullable(),
  worker: z.enum(["codex", "claude"]),
  prompt: z.string().trim().max(8000),
  risk_level: z.enum(["low", "medium", "high"]),
  speech: z.string().trim().min(1).max(1200),
  action: z.object({
    name: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/),
    args: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
      z.union([z.string().max(1000), z.number().finite(), z.boolean(), z.null()]))
      .refine(value => Object.keys(value).length <= 20 && JSON.stringify(value).length <= 4000),
  }).strict().nullable().optional(),
  /** Whether the words made sense as something said to Sandy; older decisions omit it. */
  heard: z.enum(["clear", "unclear", "not_for_me"]).optional(),
}).strict();

export type VoiceDecisionData = z.infer<typeof VoiceDecision>;

export interface VoiceTurnResponse {
  sources?: Array<{title:string;url:string}>;
  speech: string;
  job_id?: string;
  needs_confirmation?: boolean;
  confirm_token?: string;
  confirm_expires_at?: string;
  session_id?: string;
  /** Set when Sandy answered because part of her failed; bug_report when a report was stored. */
  fault?: "failed";
  bug_report?: string | boolean;
  /** Whether a hands-free device should keep listening after this reply; omitted means the device decides. */
  listen?: boolean;
  /** Set when the words could not be understood; end_session when Sandy stopped listening because of it. */
  heard?: "unclear" | "not_for_me";
  end_session?: boolean;
  /** Set when the reply should show a Sign in with Google button. */
  connect?: "google";
  /** Things to show with the reply: places with directions, links, a coding job to follow. */
  cards?: ReplyCard[];
  /** Short follow-ups the owner can tap to send. */
  suggestions?: string[];
  /** In a registered diagnostic conversation, the job or action Sandy would have started; nothing ran. */
  dry_run?: { intent: "job" | "action"; target_project: string | null; worker: string; action: string | null; risk_level: string; would_confirm: boolean };
}

export type ReplyCard =
  | { kind: "place"; title: string; rating?: number; reviews?: number; category?: string; price?: string; address?: string; note?: string;
      hours?: string; open?: boolean; maps_url?: string; maps_query: string; order_url?: string }
  | { kind: "link"; title: string; url: string; note?: string }
  | { kind: "job"; job_id: string; title: string };
