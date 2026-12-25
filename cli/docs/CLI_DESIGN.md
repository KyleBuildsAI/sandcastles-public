# CLI design language

This document defines the visual language for the Sandcastles CLI. It is
derived from study of Anthropic's Claude Code CLI, adapted for our
single-user, self-hosted context.

## Reference

The primary reference is Claude Code, which renders its terminal UI
through a React fork of Ink, with Yoga for layout. Key sources:

* Full verb list (184 words) captured February 2026
* Six-glyph radial flower spinner: `· ✢ ✳ ✶ ✻ ✽`
* Two-component render split (SpinnerAnimationRow at 50ms, parent at props-change)
* Exponential moving average for stall intensity
* 190-line sub-character progress bars using Unicode block elements

We adopt the architectural patterns and replace the visual surface.

## Anatomy of a status line

Every status line in Sandcastles has the same five-part structure.

```
▅ Sandcastles… (12s · ↓ 847 tokens · esc to interrupt)
│ │           │  │    │             │
│ │           │  │    │             └── static hint
│ │           │  │    └── live rounded token count
│ │           │  └── live elapsed seconds
│ │           └── static ellipsis
│ └── active verb (cycles every 3.5s, shimmer sweeps every 50ms)
└── active glyph (cycles per state-specific tick_ms)
```

## Typography

* **Monospace only.** Required fonts render our block glyphs correctly:
  JetBrains Mono, Fira Code, Menlo, Hack, Cascadia Code.
* **No font styling beyond bold and color.** No italics, no underlines.
* **No typographic hierarchy beyond color.** The terminal is a flat
  plane. Size is fixed.

## Color system

Four colors only. Every surface uses one of these, no exceptions.

| Role          | Hex       | Used for                                    |
| ------------- | --------- | ------------------------------------------- |
| Glyph gold    | `#E6B800` | spinner glyphs, banner accents              |
| Verb cyan     | `#4DD0E1` | active verb, SANDCASTLES wordmark           |
| Completion    | `#7FE3A5` | done line, success states                   |
| Meta gray     | `#666666` | timer, token count, static hints            |

The shimmer sweep across the verb modulates brightness between 140 and
255 in pure grayscale, not color. This is intentional: we keep the color
palette stable and use luminance to convey motion.

## The three states

Sandcastles has a three-verb vocabulary of spinners, one per pipeline
phase. The full technical spec lives in `SPINNER_SPEC.md`. Summary:

| State      | Cycle  | When it shows                        |
| ---------- | ------ | ------------------------------------ |
| Thinking   | tower  | model is processing, no output yet   |
| Streaming  | tide   | tokens are flowing back from the API |
| Tooling    | flag   | a tool, subagent, or MCP is running  |

The user learns this mapping unconsciously. After one session they can
tell from peripheral vision what phase of work is in flight.

## Accessibility

A real issue was filed against Claude Code (issue #25095) about rapid
peripheral motion causing cognitive load. We take this seriously.

* The spinner must be disable-able via a config key
  (`spinner.enabled: false` in `spinner.json`) without breaking the CLI.
* When disabled, replace the spinner with a single static dot `●` plus
  the verb and meta.
* Our default shimmer tick is 50ms (20 fps). If a user reports
  distraction, advise them to set `shimmer_tick_ms: 250` (4 fps) as a
  first softening step before disabling entirely.
* Verb rotation at 3.5s is the slowest that still feels alive. Do not
  go below 3s without strong reason.

## Completion line

When any state completes, the spinner is replaced by a single line.

```
● Done in 4s · 1,250 tokens
```

The dot is completion green. The text is the default terminal foreground.
If you have the past-tense mapping for the final verb, prefer it:

```
● Sandcastled in 4s · 1,250 tokens
```

But a fallback to "Done in Ns" is always acceptable. Do not block ship
on missing past-tense forms.

## Welcome banner

The banner is the first thing the user sees. Its ASCII castle art is
defined in `prompts/01-welcome-banner.md`. Rules:

* Cyan wordmark (`SANDCASTLES`) on a double-rule line.
* Gold glyphs for the castle art.
* Gray for separators and version number.
* A green dot plus the word "authenticated" when session is authed.
* A pink castle emoji prompt indicator on the input line.

## Prompt indicator

After the banner, the user interacts with a REPL. The prompt indicator
sits at the start of each input line.

```
🏰  >
```

The castle emoji is the one place we permit an emoji in the UI, because
it appears in the input shell not in streamed output, and because it
reinforces the brand identity on every keystroke.

## What we do not do

* No gradients, drop shadows, or blur (terminals cannot render them).
* No progress bars for indeterminate work. Use the spinner.
* No rainbow or rotating-color effects.
* No beeps, bells, or audio.
* No clearing the screen on startup. Respect scrollback.
* No modal overlays or alternate screen buffers for normal operation.
