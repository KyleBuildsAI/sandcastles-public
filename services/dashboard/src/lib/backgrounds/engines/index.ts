import type { BackgroundEngine } from "../types";
import { driftField, constellation, rainTrails, orbits } from "./particles";
import { auroraVeil, plasmaMist, breathingGradient, contourFlow } from "./fields";
import { gridPulse, sandStrata } from "./geometric";
import { nebulaDrift } from "./nebula-drift";
import { slowBreath } from "./slow-breath";
import { filingField } from "./filing-field";
import { curlStreams } from "./curl-streams";
import { fogPan } from "./fog-pan";
import { gridTide } from "./grid-tide";
import { voronoiDrift } from "./voronoi-drift";
import { blueprintTracer } from "./blueprint-tracer";
import { sineStack } from "./sine-stack";
import { ribbonFlag } from "./ribbon-flag";
import { duneDolly } from "./dune-dolly";
import { focusRack } from "./focus-rack";
import { fireflyFlicker } from "./firefly-flicker";
import { inkBloom } from "./ink-bloom";
import { stillStars } from "./still-stars";
import { orbitals } from "./orbitals";
import { drizzleVeil } from "./drizzle-veil";
import { agentPings } from "./agent-pings";
import { lifecycleDrift } from "./lifecycle-drift";
import { sandfall } from "./sandfall";

// The animated-background engines. Order = how they appear in the picker.
export const ENGINE_LIST: BackgroundEngine[] = [
  driftField,
  auroraVeil,
  constellation,
  gridPulse,
  contourFlow,
  rainTrails,
  breathingGradient,
  orbits,
  plasmaMist,
  sandStrata,
  nebulaDrift,
  slowBreath,
  filingField,
  curlStreams,
  fogPan,
  gridTide,
  voronoiDrift,
  blueprintTracer,
  sineStack,
  ribbonFlag,
  duneDolly,
  focusRack,
  fireflyFlicker,
  inkBloom,
  stillStars,
  orbitals,
  drizzleVeil,
  agentPings,
  lifecycleDrift,
  sandfall,
];
