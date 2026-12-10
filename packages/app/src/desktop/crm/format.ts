const DAY = 86_400_000;

export function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Whole calendar days from today to `ms` (negative = past). */
export function daysFromToday(ms: number, now = new Date()): number {
  return Math.round((startOfDay(new Date(ms)) - startOfDay(now)) / DAY);
}

export function formatAgo(ms: number, now = new Date()): string {
  const d = -daysFromToday(ms, now);
  if (d <= 0) return "Today";
  if (d === 1) return "Yesterday";
  if (d < 14) return `${d} d ago`;
  if (d < 60) return `${Math.round(d / 7)} wk ago`;
  return `${Math.round(d / 30)} mo ago`;
}

export interface DueInfo { label: string; overdue: boolean; today: boolean }

export function formatDue(ms: number | null | undefined, now = new Date()): DueInfo {
  if (ms == null) return { label: "No date", overdue: false, today: false };
  const d = daysFromToday(ms, now);
  if (d < 0) return { label: `Overdue · ${-d} d`, overdue: true, today: false };
  if (d === 0) return { label: "Today", overdue: false, today: true };
  return { label: `In ${d} d`, overdue: false, today: false };
}

export function formatDate(ms: number, withYear = false): string {
  return new Date(ms).toLocaleDateString("en-GB", { weekday: withYear ? undefined : "short", day: "numeric", month: "short", ...(withYear ? { year: "numeric" } : {}) });
}

/** Value for <input type="datetime-local"> in local time. */
export function toDatetimeLocal(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fromDatetimeLocal(value: string): number | null {
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/** Local 09:00 on the day `offset` days from now. */
export function dayOffset(offset: number): number {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  d.setHours(9, 0, 0, 0);
  return d.getTime();
}
