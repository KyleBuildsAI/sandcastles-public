/**
 * Sandy feature flag (Piece 1 - ships dark).
 *
 * The overlay only renders when VITE_SANDY_ENABLED is set to "true"
 * at build time. Operator flips by exporting VITE_SANDY_ENABLED=true
 * before the dashboard build (vite reads VITE_* into import.meta.env).
 *
 * Default: undefined → false → button hidden.
 */
export const SANDY_ENABLED = import.meta.env.VITE_SANDY_ENABLED === "true"
