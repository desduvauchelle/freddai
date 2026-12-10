// Threads from the former in-app Scout feature (now a separate app) stay hidden so old automation runs don't flood the lists.
const LEGACY_SCOUT_KINDS = ["scout_run", "scout_skill"];

export function isLegacyScoutThread(thread: { origin?: { kind?: string } | string | null }): boolean {
  const origin = thread.origin;
  const kind = typeof origin === "string" ? origin : origin?.kind;
  return kind !== undefined && LEGACY_SCOUT_KINDS.includes(kind);
}
