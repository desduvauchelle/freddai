/** Suggestion settings. Suggestions run only when the user clicks "Find suggestions"; there is no schedule. Settings live in scout-buckets.json (`settings`), the caller persists them through the reducer. */
import type { ScoutState } from "./types";

export const suggestLastRunAt = (s: Pick<ScoutState, "buckets">): number | undefined => s.buckets.settings?.suggestLastRunAt;

/** Result of one detection call, as the app and the Rules page see it. */
/** `note` explains a zero result when part of the inflow cannot be mined (mailboxes read through a connected service). */
export type SuggestOutcome = { kind: "done"; count: number; note?: string } | { kind: "skipped" } | { kind: "error"; message: string };
