import type { VoiceTurnInput, VoiceTurnResponse } from "../../contracts/voice-turns.js";

/**
 * What Sandy does when the words make no sense as something said to her: usually a false wake word
 * picking up a game, the TV or people talking. The first time she asks once; if the next words are
 * no clearer she stops listening instead of answering speech that was never meant for her.
 */

// Sounds with no request in them. Yes/no words ("yeah", "nope", "okay") are real answers and stay out.
const NOISE_WORD = /^(?:a+h*|a+w+|o+h*|w+o+w+|w+h+o+a+|u+m+|u+h+|e+r+m*|h+m+|m+|m+h+m+|h+u+h+|(?:h+a+)+h*|(?:h+e+)+h*|e+h+|u+g+h+|a+r+g+h+|o+o+f+|o+w+|y+o+|h+e+y+)$/;
// What the recognizer writes for music, laughter or silence.
const NON_SPEECH = /^(?:\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|you|bye|\.+|…)$/i;

export function isNoise(text: string): boolean {
  const trimmed = text.trim();
  if (NON_SPEECH.test(trimmed)) return true;
  const words = trimmed.toLowerCase().replace(/[^a-z\s']/g, " ").split(/\s+/).filter(Boolean);
  return words.length === 0 || words.every(word => NOISE_WORD.test(word));
}

/** The previous turn only counts when it was recent; an hour-old miss says nothing about now. */
export const UNCLEAR_WINDOW_MS = 90_000;
const ASK_AGAIN = [
  "Sorry, I didn't quite understand that. Could you say it again?",
  "I didn't quite catch that. Could you say it again?",
  "That didn't come through clearly. Could you say it once more?",
];

export function unclearReply(
  request: Pick<VoiceTurnInput, "source">,
  heard: "unclear" | "not_for_me",
  previous: { route: string | null; at?: Date } | null,
  now: Date,
  random: () => number = Math.random,
): { response: VoiceTurnResponse; route: "unclear" | "unclear_stopped" } {
  const repeated = previous?.route === "unclear" && (!previous.at || now.getTime() - previous.at.getTime() <= UNCLEAR_WINDOW_MS);
  if (repeated) {
    // The speaker goes quiet; a screen or phone gets a word so the conversation does not just hang.
    const speech = request.source === "ha" ? "" : "I'll stand by.";
    return { route: "unclear_stopped", response: { speech, heard, listen: false, end_session: true } };
  }
  const speech = ASK_AGAIN[Math.min(ASK_AGAIN.length - 1, Math.floor(random() * ASK_AGAIN.length))];
  return { route: "unclear", response: { speech, heard, listen: true } };
}
