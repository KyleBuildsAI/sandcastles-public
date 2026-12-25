# Verb bank

The Sandcastles verb bank is a curated list of 104 present-tense,
third-person-singular verbs that all start and end with the letter S.

## Why this constraint

Every verb appears in the same sentence structure in the user's terminal:

```
▅ <Verb>… (3s · ↓ 128 tokens · esc to interrupt)
```

Read as prose, this becomes "Sandcastles" or "Swashbuckles" or
"Strategizes" describing the model's action. The S-to-S constraint does
three things at once:

1. **Brand reinforcement.** Sandcastles starts with S. Every verb echoes
   the name subliminally on every tick.
2. **Alliterative identity.** The list has a rhythm. Users who scroll
   through the logs see an immediately recognizable pattern.
3. **Filtering heuristic.** "Does it start with S and end with S?" is a
   cheap contribution test. Pull requests adding verbs that violate the
   rule are trivially rejected.

## Grammar rules

Every word in the bank must satisfy all four:

1. Starts with a capital S.
2. Ends with a lowercase s.
3. Is a present-tense third-person singular verb. "Sandcastles," not
   "Sandcastling" or "Sandcastled."
4. Reads naturally in the sentence "The model <word>…"

Borderline cases resolved by rule 4:

* "Sways" - natural, in.
* "Shows" - ambiguous noun/verb and overused, out.
* "Snores" - implies inactivity, out.
* "Stops" - implies work has ended, out.

## The full list

```
Sandcastles    Sambas         Sashays        Savors         Scaffolds
Scampers       Scatters       Scavenges      Schemes        Scintillates
Scoops         Scours         Scrambles      Scribbles      Scrounges
Scrubs         Sculpts        Scurries       Searches       Seasons
Serenades      Shakes         Shapes         Shatters       Shells
Shenanigans    Shimmers       Shimmies       Shipwrecks     Shivers
Shores         Showboats      Shuffles       Sidesteps      Sifts
Simmers        Sizzles        Skedaddles     Skewers        Skims
Skips          Skitters       Skulks         Skyrockets     Slaloms
Slathers       Sleuths        Slides         Slinks         Slithers
Sloshes        Slurps         Smacks         Smolders       Smooshes
Snacks         Snafus         Snakes         Snickers       Snorkels
Snowballs      Snuggles       Soars          Somersaults    Sorts
Sparkles       Speculates     Spins          Spirals        Splashes
Splats         Splooshes      Sprawls        Sprinkles      Sprints
Spritzes       Sprouts        Squiggles      Squishes       Stacks
Stampedes      Stargazes      Steams         Steeps         Stews
Stirs          Stitches       Strategizes    Strides        Strolls
Struts         Summits        Surfs          Surges         Swaggers
Swashbuckles   Sways          Sweeps         Swells         Swirls
Swivels        Swoops         Swooshes       Synthesizes
```

## Categories

For curating future additions, verbs fall into four buckets.

### Brand-tight (top shelf)

Verbs that directly invoke the Sandcastles theme: castles, sand, beach,
sea, building. Load these at higher frequency if we ever implement
weighted selection.

Sandcastles, Scaffolds, Shores, Shipwrecks, Shells, Sculpts, Stacks,
Summits, Surfs, Surges, Swells, Swashbuckles, Sways.

### Technical (reads credibly)

Verbs that sound like real AI or compute work. Ground the list so
observers do not dismiss it as whimsical.

Schemes, Scours, Scrambles, Searches, Sorts, Speculates, Spins, Sprints,
Stacks, Stitches, Strategizes, Synthesizes.

### Playful (personality)

Verbs that make the user smile. Use them sparingly or they dominate the
vibe.

Shenanigans, Snafus, Splooshes, Squiggles, Smooshes, Snickers, Swaggers,
Scampers, Skedaddles.

### Movement (flow verbs)

Verbs that imply motion. These pair especially well with the tide and
flag cycles.

Scurries, Slaloms, Slides, Slinks, Slithers, Skitters, Skips, Soars,
Somersaults, Spirals, Swoops, Swooshes.

## Extending the list

If you want to add a verb:

1. Verify all four grammar rules pass.
2. Read it in the template: "The model <word>…" Does it sound natural?
3. Decide which category it falls into. If it does not fit any of the
   four, rethink.
4. Add it to `spinner.json` `verbs` array, alphabetically.
5. Run `python sandcastles_spinner.py` to confirm it renders cleanly
   with the shimmer sweep. Very long verbs (>15 chars) may look stretched.

Do not remove verbs without replacing them. The list should stay at or
above 100 entries so rotations feel varied over long sessions.

## Past-tense mapping (optional, forward-looking)

Claude Code replaces the present-tense verb with a past-tense form on
completion, producing lines like "Baked for 42s" instead of "Done in 42s."
Sandcastles can support this by adding an optional `past` key to each
verb via a companion map file. Until that exists, use the fallback:

```
● Done in 4s · 1,250 tokens
```

A partial past-tense mapping is tolerable. The spinner falls back to
"Done in Ns" for any verb without a registered past form.

## License and provenance

This list is original to Sandcastles. It was curated in April 2026,
drawing inspiration from Claude Code's 184-word "ing" list but sharing
no verbs directly. Use freely within the Sandcastles project.
