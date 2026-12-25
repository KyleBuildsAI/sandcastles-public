# Sandcastles

Sandcastles is a self-hosted, AI-native operating system delivered as a
terminal-first CLI. It runs on your own server and is designed for
single-user, keyboard-driven operation.

This file is auto-loaded by Claude Code at the start of every session in
this repository. Read it before making any changes.

## Design philosophy

Three principles govern every UI decision in this project.

**Calm by default.** The terminal is a place of focus. Animation exists to
convey real state, never to decorate. No shimmer, sparkle, or motion that
does not correspond to work actually happening.

**State-aware feedback.** The user should always be able to tell what
kind of work is in flight at a glance. We use three spinner cycles mapped
to three distinct states. See `docs/SPINNER_SPEC.md`.

**Personality without cost.** Sandcastles has voice. It uses a custom
104-word verb bank, all starting and ending with the letter S, chosen to
reinforce the brand and make waiting enjoyable. See `docs/VERB_BANK.md`.

## Reference implementation

We borrow directly from Anthropic's Claude Code CLI, which pioneered this
style of terminal interface. The relevant borrowings:

* Two-part render architecture (outer state holder + inner animation row)
* Shimmer color sweep across the active verb
* Rounded token counter to avoid re-render thrash on slow terminals
* Exponential-moving-average stall detection for network degradation
* Transient spinner that clears itself and leaves a final completion line

Where Claude Code uses a radial flower of asterisks, Sandcastles uses
three shape-based cycles (tower, tide, flag) that tie to our brand. See
`docs/CLI_DESIGN.md` for the full visual spec.

## Stack

Primary implementation is Python 3.11+ with the `rich` library for live
terminal rendering. A Node/Ink port is planned for feature parity with
Claude Code's rendering stack. See `prompts/04-node-ink-port.md`.

The spinner module lives at `src/sandcastles_spinner.py` and is already
built. When integrating, import from there rather than rewriting.

## Brand colors (non-negotiable)

These three colors must appear consistently in the banner, the spinner,
and the completion line. If you change them in one place, change them
everywhere.

* Glyph gold: `#E6B800`
* Verb cyan: `#4DD0E1`
* Completion green: `#7FE3A5`
* Meta gray: `#666666`

## Absolute rules

1. **Never hardcode verbs in source.** Always load from `spinner.json`.
2. **Never use emoji in spinner output.** Unicode geometric glyphs only.
3. **Never block the render loop for I/O.** Token counts and state
   updates must be written to shared state, never rendered inline.
4. **Never print to stdout while the spinner is active.** Use the rich
   console passed to the spinner, or stop the spinner first.
5. **Always use present-tense third-person singular for verbs.**
   "Sandcastles," "Swashbuckles," "Sprints." Never "ing" forms.
6. **Completion line uses past tense.** "Done in 4s" is fine.
   "Swashbuckled for 4s" is better when the budget allows the mapping.

## Where things live

```
sandcastles/
├── SANDCASTLES.md                     <- this file
├── docs/
│   ├── CLI_DESIGN.md             <- visual design language
│   ├── SPINNER_SPEC.md           <- spinner architecture
│   └── VERB_BANK.md              <- the 104-word list + rules
├── prompts/
│   ├── 01-welcome-banner.md      <- build the startup screen
│   ├── 02-cli-shell-and-repl.md  <- build the main entry + REPL
│   ├── 03-spinner-integration.md <- wire the spinner into API calls
│   └── 04-node-ink-port.md       <- optional Node port
└── src/
    ├── sandcastles_spinner.py    <- the spinner module (built)
    └── spinner.json              <- runtime config
```

## How to use the prompts folder

Each file in `prompts/` is a self-contained build instruction. Paste one
into a fresh Claude Code session and it will produce the corresponding
component against the specs in `docs/`. They are numbered in the order
they should be executed if building Sandcastles from scratch.
