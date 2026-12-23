/** Pure helpers for the Feed page. No React. Contract: crates `scout_feed_list` (camelCase). */

export interface FeedEntry {
  id: string; itemId: string; account: string; threadId: string; messageId: string;
  bucketId: string; bucketName: string; fromName: string; fromEmail: string; subject: string;
  summary: string; highlights: string[];
  /** One line stating the key fact. Absent on older posts: the subject leads instead. */
  headline?: string;
  /** The most useful link in the email, shown as a small link button. */
  link?: { label: string; url: string };
  /** Structured order / shipping facts, when the email is an order, shipment or delivery notice. */
  order?: FeedOrder;
  /** True once the reader opened the post or marked it read. Absent = unread. */
  read?: boolean;
  /** ISO timestamps. */
  receivedAt: string; createdAt: string;
  /** Set when the summary failed; the post still shows. */
  error?: string;
  /** The model that wrote the summary, when the host recorded it. */
  model?: string;
}
export interface FeedOrderItem { name: string; qty?: number; price?: number }
export type FeedOrderStatus = "ordered" | "shipped" | "out_for_delivery" | "delivered" | "cancelled" | "returned" | "other";
export interface FeedOrder {
  status: FeedOrderStatus; items: FeedOrderItem[];
  total?: number; currency?: string; orderNumber?: string;
  /** `YYYY-MM-DD`: expected arrival, or the delivery date once delivered. */
  arrival?: string;
}
/** `unread` = every unread post for the asked account, independent of paging. */
export interface FeedPage { entries: FeedEntry[]; nextBefore?: string; unread?: number }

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

export const FEED_MAX_CHIPS = 2;
const CHIP_MAX_CHARS = 40;
const RESTATING = /^(company|project|repo|repository|org|organization|sender|from|run link|link|url)\s*:/i;
/** The few short facts worth a chip: at most two, no URLs, no "Company: ..." restatements (older posts carry those). */
export function feedChips(entry: Pick<FeedEntry, "highlights">): string[] {
  return entry.highlights.map(h => h.trim()).filter(h => h && !/https?:\/\//i.test(h) && !RESTATING.test(h))
    .map(h => (h.length > CHIP_MAX_CHARS ? `${h.slice(0, CHIP_MAX_CHARS - 1).trimEnd()}…` : h)).slice(0, FEED_MAX_CHIPS);
}

/** What the card leads with: the model's headline, else the subject. */
export const feedHeadline = (e: Pick<FeedEntry, "headline" | "subject">): string => e.headline?.trim() || e.subject.trim() || "(no subject)";

/** The summary, unless it only repeats the headline. */
export function feedSummary(e: Pick<FeedEntry, "headline" | "subject" | "summary">): string {
  const s = e.summary.trim();
  return s.toLowerCase() === feedHeadline(e).toLowerCase() ? "" : s;
}

/** "$29.99", "29.99 EUR". A missing, zero or negative amount is "not stated" and returns undefined: never print "0.00 USD". */
export function feedMoney(amount: number | undefined, currency?: string): string | undefined {
  if (amount === undefined || !Number.isFinite(amount) || amount <= 0) return undefined;
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "USD" }).format(amount); }
  catch { return `${amount.toFixed(2)}${currency ? ` ${currency}` : ""}`; }
}

export const FEED_ORDER_LABEL: Record<FeedOrderStatus, string> = { ordered: "Ordered", shipped: "Shipped", out_for_delivery: "Out for delivery", delivered: "Delivered", cancelled: "Cancelled", returned: "Returned", other: "Order" };

/** "Ordered 1 item: Personal Care" -> status, count and category. Amazon subjects name a category, not the product. */
export function feedOrderFromSubject(subject: string): { status: FeedOrderStatus; count: number; category: string } | undefined {
  const m = /^(ordered|shipped|delivered|out for delivery|cancelled|canceled)\s+(\d+)\s+items?\s*:\s*(.+)$/i.exec(subject.trim());
  if (!m) return undefined;
  const k = m[1]!.toLowerCase().replace(/ /g, "_");
  return { status: (k === "canceled" ? "cancelled" : k) as FeedOrderStatus, count: Number(m[2]), category: m[3]!.trim() };
}

/** Date-only `YYYY-MM-DD` as "Dec 11" without a timezone shift. */
export function feedDate(ymd: string | undefined): string | undefined {
  const m = ymd && /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd);
  if (!m) return undefined;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export const feedUnreadCount = (entries: FeedEntry[]): number => entries.reduce((n, e) => n + (e.read ? 0 : 1), 0);
/** Marks `ids` read (or every entry when `ids` is undefined). */
export const markEntriesRead = (entries: FeedEntry[], ids?: ReadonlySet<string>): FeedEntry[] => entries.map(e => (e.read || (ids && !ids.has(e.id)) ? e : { ...e, read: true }));
