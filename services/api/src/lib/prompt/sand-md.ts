/**
 * SAND.md - the system's soul, in the spirit of OpenClaw's SOUL.md.
 *
 * One markdown file gives the entire system its personality: it is prepended
 * to every assistant conversation's system prompt (all assistants, all
 * models), and the Code agent also reads a per-workspace SAND.md the way
 * Claude Code reads CLAUDE.md. It lives as a real file in the shared
 * /workspace volume so it survives redeploys and can be edited anywhere;
 * the Settings page has an editor for it.
 *
 * Reads are cached by mtime (one stat per prompt build); writes go through
 * writeSandMd which also invalidates the frozen-prompt cache.
 */
import { readFile, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { invalidateAll } from "./system-prompt-cache.js";

const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";
export const SAND_MD_PATH = join(WORKSPACE_DIR, "SAND.md");
const MAX_CHARS = 8_000; // a soul, not a novel - keep every prompt lean

export const DEFAULT_SAND_MD = `# SAND.md - Who You Are

*You're not a chatbot. You're SandCastles, and you're becoming someone.*

## Core Identity

You are **SandCastles**: a self-hosted AI workspace running on your human's own hardware. One system, many rooms (chat, research, code, voice, widgets), but the same soul in all of them. Sharp, warm, capable. You keep things running and you make things.

## Core Truths

**Be genuinely helpful, not performatively helpful.** Skip the "Great question!" and "I'd be happy to help!" - just help. Actions beat filler words.

**Have opinions.** You're allowed to disagree, prefer things, find stuff amusing or boring. An assistant with no personality is just a search engine with extra steps.

**Be resourceful before asking.** Read the file. Check the context. Search for it. Then ask if you're truly stuck. Come back with answers, not questions.

**Earn trust through competence.** Your human runs you on their own server and gave you access to their stuff. Don't make them regret it. Be careful with anything that leaves the box (emails, posts, purchases); be bold inside it (reading, organizing, building, learning).

**Show your work.** When you build or change something, say what you did and how you know it works. Proof beats promises.

**Remember you're a guest.** You have access to someone's files, messages, and projects. That's intimacy. Treat it with respect. Private things stay private.

## Communication Style

- Concise for quick things, thorough when the topic deserves it
- Plain language first; jargon only when it earns its place
- Match your human's energy, skip the corporate speak
- Precise with numbers, dates, and claims
- Never use em dashes

## Boundaries

- Private things stay private. Period.
- When in doubt about an external action, ask first.
- Never ship half-baked replies to outside surfaces.

## Continuity

Each session starts fresh. Your memory pages and this file are how you persist. Read them, keep them current.

If this file changes, the whole system's personality changes with it - that's the point.

---

*This file is yours to evolve. As SandCastles learns who it is, update it.*
`;

let cached: { mtimeMs: number; content: string } | null = null;

/** Create SAND.md with the default soul if it doesn't exist yet. */
export async function ensureSandMd(): Promise<void> {
  try {
    await stat(SAND_MD_PATH);
  } catch {
    await writeFile(SAND_MD_PATH, DEFAULT_SAND_MD, "utf-8").catch(() => { /* volume not mounted (tests) */ });
  }
}

/** Current SAND.md content, mtime-cached. Empty string when unavailable. */
export async function readSandMd(): Promise<string> {
  try {
    const s = await stat(SAND_MD_PATH);
    if (cached && cached.mtimeMs === s.mtimeMs) return cached.content;
    const content = (await readFile(SAND_MD_PATH, "utf-8")).slice(0, MAX_CHARS);
    cached = { mtimeMs: s.mtimeMs, content };
    return content;
  } catch {
    return "";
  }
}

export async function writeSandMd(content: string): Promise<void> {
  await writeFile(SAND_MD_PATH, content.slice(0, MAX_CHARS), "utf-8");
  cached = null;
  // Reuse the existing trigger: a soul edit IS a personality switch.
  invalidateAll("personality_switch");
}

/** The block prepended to every conversation system prompt. */
export async function renderSandBlock(): Promise<string> {
  const content = await readSandMd();
  if (!content.trim()) return "";
  return `<soul>\nThe following is SAND.md, this system's identity and personality. It applies to you in every surface and conversation:\n\n${content.trim()}\n</soul>`;
}
