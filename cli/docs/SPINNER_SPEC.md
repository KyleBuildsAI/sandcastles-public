# Spinner architecture specification

This document is the technical contract for the Sandcastles spinner. The
reference implementation is `src/sandcastles_spinner.py`. Any port or
refactor must preserve the behaviors described here.

## Purpose

Give the user continuous, calm, glanceable feedback about three distinct
classes of work in flight, without stealing attention from their task.

## The three cycles

### Tower (main thinking)

```json
["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█", "▇", "▆", "▅", "▄", "▃", "▂"]
```

Fourteen frames. Tick 90ms. Represents a sandcastle being built up
and washed down by the tide. Used for the slowest, most attention-heavy
state: waiting on the model to begin responding.

### Tide (streaming)

```json
["∼", "∽", "≈", "≋", "≈", "∽"]
```

Six frames. Tick 110ms. A gentle wave cycle. Used while tokens are
flowing in from the API so the motion matches the data flow.

### Flag (tool execution)

```json
["╱", "│", "╲", "│"]
```

Four frames. Tick 130ms. A pennant waving on the castle spire. Used for
tool calls, subagent invocations, and MCP server calls. Shortest cycle
because tool calls are usually the shortest state.

## Rendering architecture

Two logical components. Never merge them.

### State holder (outer)

Owns `verb`, `tokens`, `start_time`, `cycle_name`. Re-renders only when
these props change. Handles verb rotation (default 3.5s) by picking a
new random verb from `verbs` in config.

### Animation row (inner)

Runs the render loop at `shimmer_tick_ms` (default 50ms, 20 fps). Reads
current props from state holder. Computes:

1. Glyph index based on elapsed time modulo `cycle.tick_ms`
2. Shimmer phase based on wall-clock modulo sweep period
3. Rounded token count (`tokens // token_rounding * token_rounding`)
4. Elapsed seconds (integer floor of `time.time() - start_time`)

Emits one rich Text composition per tick.

### Why this split

Without separation, every prop update triggers a full re-render including
the 20 fps animation frames, producing visible flicker in slower
terminals. Claude Code measured a 15x reduction in parent re-renders
from this split (from ~383 per turn to ~25).

## Shimmer algorithm

For each character at position `i` in a verb of length `n`:

```
dist = abs((i / (n - 1)) - phase)        # 0 to 1, distance from sweep center
brightness = 255 - min(dist, 1.0) * 115  # 255 = bright, 140 = dim
color = f"rgb({brightness},{brightness},{brightness})"
```

The `phase` advances at approximately 1.1 units per second, producing a
gentle left-to-right sweep. Wrapping at 1.0 produces a continuous loop.

The sweep is grayscale only. Do not apply a color gradient. The brand
color of the verb (cyan) is reserved for the idle or disabled state.

## Stall detection (forward-looking)

Claude Code uses an exponential moving average to detect connection
stalls gracefully:

```python
stalled_intensity += (target - stalled_intensity) * 0.1
```

Where `target` is 1.0 when no tokens have arrived in >2s, 0.0 otherwise.
The shimmer color fades toward red as `stalled_intensity` approaches 1.0.

This is not in the reference implementation yet but should be added. The
intent is to avoid a binary "stalled/not stalled" flip that startles the
user, and instead let them feel the connection degrading.

## Config contract

The spinner reads from `~/.sandcastles/spinner.json` on first run. The
module writes defaults to this path if it does not exist. All keys are
optional. Unknown keys are ignored. Older configs are merged with
defaults so the spinner never breaks after an upgrade.

Required shape:

```json
{
  "cycles": {
    "tower": { "glyphs": [...], "tick_ms": int, "description": str },
    "tide":  { "glyphs": [...], "tick_ms": int, "description": str },
    "flag":  { "glyphs": [...], "tick_ms": int, "description": str }
  },
  "verbs": ["Sandcastles", ...],
  "verb_rotation_ms": int,
  "shimmer_tick_ms": int,
  "glyph_color": "#RRGGBB",
  "verb_color": "#RRGGBB",
  "meta_color": "#RRGGBB",
  "done_color": "#RRGGBB",
  "show_tokens": bool,
  "token_rounding": int
}
```

## Public API

```python
from sandcastles_spinner import Spinner, thinking, streaming, tooling

# Explicit cycle
with Spinner(cycle="tower") as s:
    s.tokens += 128  # update during work
    ...

# Convenience helpers for the three mapped states
with thinking(): ...     # cycle="tower"
with streaming(): ...    # cycle="tide"
with tooling(): ...      # cycle="flag"

# Manual control
s = Spinner(cycle="flag")
s.start()
try: ...
finally: s.stop("file_read done")
```

## Thread safety

The spinner runs its render loop in a daemon thread. The main thread is
free to mutate `s.tokens` and call `s.stop()`. No other attributes should
be mutated while the spinner is running. If you need to change cycles
mid-flight, stop the current spinner and start a new one.

## Performance budgets

* Render tick: <5ms on a 2015-era laptop
* Wall clock drift over a 60s spinner: <100ms
* Memory: <1MB resident
* CPU: <2% of one core during active spin

If any of these are exceeded, something is wrong. Do not add features
that push past these budgets without explicit discussion.

## What the spinner must never do

* Hold a lock that any user-visible code path needs
* Print anything to stdout that bypasses the `rich.Console`
* Modify global state (logging levels, signal handlers, tty modes)
* Survive its owning `with` block
* Swallow exceptions raised in the owning block
