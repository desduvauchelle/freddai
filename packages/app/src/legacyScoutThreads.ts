// Origin test for threads Scout's automation started (runs, skills). The lists hide them unless they need the user: see `hiddenFromDashboard` in scoutBucketThreads.ts.
const LEGACY_SCOUT_KINDS = ["scout_run", "scout_skill"];

export function isLegacyScoutThread(thread: { origin?: { kind?: string | null } | string | null }): boolean {
  const origin = thread.origin;
  const kind = typeof origin === "string" ? origin : origin?.kind;
  return kind != null && LEGACY_SCOUT_KINDS.includes(kind);
}
