import type { AutoMode } from "../auto-api";

/** A bucket's mode as the user sees it. `paused` is a flag on Baby monitor / Automatic; `unknown` means the host has not told us (loading, failed, or no entry): never shown as Off. */
export type ModeKey = AutoMode | "paused" | "unknown";

export const MODE_NAME: Record<ModeKey, string> = { draft: "Off", training: "Baby monitor", automatic: "Automatic", paused: "Paused", unknown: "Mode unknown" };
export const MODE_HINT: Record<ModeKey, string> = {
  draft: "Not running. Nothing happens to new mail.",
  training: "Scout proposes each action; you approve it in the inflow.",
  automatic: "Scout runs the steps on its own; every step is logged and can be undone.",
  paused: "Not running until you resume it.",
  unknown: "Scout could not read this bucket's mode.",
};
/** Colour family of each mode (see `.bmi-*` in buckets.css). */
export const MODE_TONE: Record<ModeKey, "muted" | "training" | "automatic"> = { draft: "muted", training: "training", automatic: "automatic", paused: "muted", unknown: "muted" };

/** The mode a bucket shows: Paused wins over Baby monitor / Automatic; Off is never paused. */
export const modeKeyOf = (mode: AutoMode, paused?: boolean): ModeKey => (mode !== "draft" && paused ? "paused" : mode);
