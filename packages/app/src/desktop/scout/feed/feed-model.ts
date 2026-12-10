/** Pure helpers for the Feed page. No React. Contract: crates `scout_feed_list` (camelCase). */

export interface FeedEntry {
  id: string; itemId: string; account: string; threadId: string; messageId: string;
  bucketId: string; bucketName: string; fromName: string; fromEmail: string; subject: string;
  summary: string; highlights: string[];
  /** ISO timestamps. */
  receivedAt: string; createdAt: string;
  /** Set when the summary failed; the post still shows. */
  error?: string;
  /** The model that wrote the summary, when the host recorded it. */
  model?: string;
}
export interface FeedPage { entries: FeedEntry[]; nextBefore?: string }

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const ms = (iso: string) => { const t = Date.parse(iso); return Number.isNaN(t) ? 0 : t; };
const startOfDay = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** "now", "5m", "2h", "Yesterday", "Mon", "Nov 3", "Nov 3, 2025". */
export function feedRelativeTime(iso: string, now: number): string {
  const t = ms(iso);
  const diff = Math.max(0, now - t);
  if (diff < MIN) return "now";
  if (diff < HOUR) return `${Math.floor(diff / MIN)}m`;
  const days = Math.round((startOfDay(now) - startOfDay(t)) / DAY);
  if (days <= 0) return `${Math.floor(diff / HOUR)}h`;
  if (days === 1) return "Yesterday";
  const d = new Date(t);
  if (days < 7) return d.toLocaleDateString("en-US", { weekday: "short" });
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString("en-US", sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/** Divider label for the day a post was received: Today, Yesterday, Earlier this week, then the month. */
export function feedDayLabel(iso: string, now: number): string {
  const t = ms(iso);
  const days = Math.round((startOfDay(now) - startOfDay(t)) / DAY);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "Earlier this week";
  return new Date(t).toLocaleDateString("en-US", { month: "long", year: "numeric" });
}

export interface FeedGroup { label: string; entries: FeedEntry[] }
/** Groups consecutive entries (already newest first) under their divider label. */
export function groupFeed(entries: FeedEntry[], now: number): FeedGroup[] {
  const groups: FeedGroup[] = [];
  for (const e of entries) {
    const label = feedDayLabel(e.receivedAt, now);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.entries.push(e); else groups.push({ label, entries: [e] });
  }
  return groups;
}

/** `bucketId` undefined = All. */
export const filterFeed = (entries: FeedEntry[], bucketId: string | undefined): FeedEntry[] => (bucketId ? entries.filter(e => e.bucketId === bucketId) : entries);

/** Buckets that have at least one entry, in first-seen order. */
export function feedBuckets(entries: FeedEntry[]): { id: string; name: string; count: number }[] {
  const m = new Map<string, { id: string; name: string; count: number }>();
  for (const e of entries) { const b = m.get(e.bucketId); if (b) b.count++; else m.set(e.bucketId, { id: e.bucketId, name: e.bucketName, count: 1 }); }
  return [...m.values()];
}

/** Merges a page into the list: an entry already shown is replaced by the incoming copy (a refetch overlaps page one). Newest first. */
export function mergeFeed(current: FeedEntry[], incoming: FeedEntry[]): FeedEntry[] {
  const m = new Map(current.map(e => [e.id, e] as const));
  for (const e of incoming) m.set(e.id, e);
  return [...m.values()].sort((a, b) => ms(b.receivedAt) - ms(a.receivedAt));
}

export function feedInitials(name: string, email: string): string {
  const words = (name.trim() || email.split("@")[0] || "?").split(/[\s._-]+/).filter(Boolean);
  const letters = words.length >= 2 ? words[0]![0]! + words[1]![0]! : (words[0] ?? "?").slice(0, 2);
  return letters.toUpperCase();
}
/** Deterministic avatar hue from the sender address. */
export const feedHue = (email: string): number => [...email.toLowerCase()].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 360, 7);
export const feedDomain = (email: string): string => email.includes("@") ? email.split("@").pop()!.toLowerCase() : email;
