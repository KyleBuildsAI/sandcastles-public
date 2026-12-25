/**
 * Detector registry. The scheduler imports this and iterates on each
 * tick. Adding a new detector = one import + one entry in the array.
 *
 * Detectors are pure modules with a single export shape (see types.ts).
 * No DI framework, no plugin system - just a typed array of objects.
 */
import { detector as scheduledWorkflowMissedWindow } from "./scheduledWorkflowMissedWindow.js";
import { detector as workflowFailureStreak } from "./workflowFailureStreak.js";
import { detector as litellmErrorSpike } from "./litellmErrorSpike.js";
import type { Detector } from "../types.js";

export const DETECTORS: Detector[] = [
  scheduledWorkflowMissedWindow,
  workflowFailureStreak,
  litellmErrorSpike,
];
