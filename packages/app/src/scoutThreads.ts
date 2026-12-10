/** Scout runs and skills are threads the Scout automation starts. They keep their project but live in Scout's Conversations view, not in the general thread lists. */
export const SCOUT_ORIGIN_KINDS = ["scout_run", "scout_skill"] as const;
export type ScoutOriginKind = (typeof SCOUT_ORIGIN_KINDS)[number];

/** `origin` as the host sends it: an object (desktop Session, companion thread) or, defensively, the bare kind string. */
type OriginLike = { kind?: string | null; thread?: unknown; project?: unknown } | string | null | undefined;

export function scoutOriginKind(thread: { origin?: OriginLike }): ScoutOriginKind | undefined {
  const o = thread.origin;
  const kind = typeof o === "string" ? o : o?.kind;
  return (SCOUT_ORIGIN_KINDS as readonly string[]).includes(kind ?? "") ? (kind as ScoutOriginKind) : undefined;
}

export function isScoutAutomationThread(thread: { origin?: OriginLike }): boolean {
  return scoutOriginKind(thread) !== undefined;
}
