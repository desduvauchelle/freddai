/**
 * Stats come from the `vanity_stats` backend command, never from transcripts: per local day
 * {threads_started, owner_messages, owner_words, turns_completed} plus today's owner messages by hour.
 * Dated from message/thread timestamps, with older records dated from execution attempts where possible;
 * undated ones are reported, not guessed.
 * Day boundaries are local midnights chosen here, so "today" is the user's local day.
 */
export type ModelUsage = { provider: string; model: string; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; cost_usd: number | null };
/** Usage fields are optional on the wire: an older desktop/satellite host does not send them (see `StatsResponse.usageAvailable`). */
export type DayStats = {
  project_ids?: string[]; threads_started: number; owner_messages: number; owner_words: number; turns_completed: number;
  input_tokens?: number; output_tokens?: number; cache_read_tokens?: number; cache_write_tokens?: number; cost_usd?: number; models?: ModelUsage[];
};
export type StatsResponse = {
  /** True only when every day carried the token usage fields; otherwise the token tiles are not shown. */
  usageAvailable?: boolean;
  days: DayStats[];
  /** One entry per `Window.monthStarts` bucket; absent on a host that predates the year / all-time ranges. */
  months?: DayStats[];
  /** Every dated record ever, unbounded by the requested windows. Absent on an older host. */
  all_time?: DayStats;
  hours_today: number[];
  undated_threads: number;
  undated_owner_messages: number;
  inferred_threads: number;
  inferred_messages: number;
};
export type GridCell = { key: string; count: number; level: 0 | 1 | 2 | 3 | 4; future: boolean };

export const WEEKS = 26;
/** Calendar months requested for the Past year / All time ranges (10 years ending with the current month). */
export const MONTHS = 120;
const pad = (n: number) => String(n).padStart(2, "0");
export const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export type Window = {
  /** N+1 local-midnight epoch ms: day i is [dayStarts[i], dayStarts[i+1]); the last day is today. */
  dayStarts: number[];
  /** 25 hour boundaries of today. */
  hourStarts: number[];
  /** Local date of each day. */
  dates: Date[];
  firstMonday: Date;
  /** MONTHS+1 local month-start epoch ms: month i is [monthStarts[i], monthStarts[i+1]); the last month is the current one. */
  monthStarts: number[];
  /** First day of each of the MONTHS months. */
  months: Date[];
};

/** Monday-first window from the Monday `WEEKS - 1` weeks back through today. */
export function statsWindow(now: number, weeks = WEEKS): Window {
  const t = new Date(now), y = t.getFullYear(), m = t.getMonth(), d = t.getDate();
  const dow = (t.getDay() + 6) % 7;
  const count = (weeks - 1) * 7 + dow + 1;
  const firstMonday = new Date(y, m, d - dow - (weeks - 1) * 7);
  const dates = Array.from({ length: count }, (_, i) => new Date(y, m, d - count + 1 + i));
  const dayStarts = [...dates.map(x => x.getTime()), new Date(y, m, d + 1).getTime()];
  const hourStarts = Array.from({ length: 25 }, (_, h) => new Date(y, m, d, h).getTime());
  const months = Array.from({ length: MONTHS }, (_, i) => new Date(y, m - (MONTHS - 1) + i, 1));
  const monthStarts = [...months.map(x => x.getTime()), new Date(y, m + 1, 1).getTime()];
  return { dayStarts, hourStarts, dates, firstMonday, monthStarts, months };
}

const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);
/** Validate a backend reply against the requested window; throws a descriptive error so a contract drift is loud. */
export function parseStats(raw: unknown, days: number, months = MONTHS): StatsResponse {
  const r = raw as Partial<StatsResponse> | null;
  if (!r || !Array.isArray(r.days) || !Array.isArray(r.hours_today)) throw new Error("vanity_stats returned an unexpected shape (expected days[] and hours_today[])");
  if (r.days.length !== days) throw new Error(`vanity_stats returned ${r.days.length} days, expected ${days}`);
  if (!r.days.every(d => d && num(d.threads_started) && num(d.owner_messages) && num(d.owner_words) && num(d.turns_completed))) throw new Error("vanity_stats days contain non-numeric fields");
  if (r.months !== undefined && (!Array.isArray(r.months) || r.months.length !== months)) throw new Error(`vanity_stats returned ${Array.isArray(r.months) ? r.months.length : "no"} months, expected ${months}`);
  if (r.months !== undefined && !r.all_time) throw new Error("vanity_stats returned months without all_time");
  const present = r.days.map(validateUsage);
  return { undated_threads: 0, undated_owner_messages: 0, inferred_threads: 0, inferred_messages: 0, ...r, usageAvailable: present.length > 0 && present.every(Boolean) } as StatsResponse;
}
const USAGE_NUMBERS = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "cost_usd"] as const;
/** True when the day carries usage, false when it carries none; throws when usage is present but malformed. */
function validateUsage(d: DayStats): boolean {
  const raw = d as Record<string, unknown>;
  const keys = [...USAGE_NUMBERS, "models"];
  if (keys.every(k => raw[k] === undefined)) return false;
  for (const k of USAGE_NUMBERS) if (!num(raw[k]) || (raw[k] as number) < 0) throw new Error(`vanity_stats day has invalid ${k}: ${JSON.stringify(raw[k])}`);
  if (!Array.isArray(raw.models)) throw new Error("vanity_stats day has invalid models (expected an array)");
  for (const m of raw.models as Record<string, unknown>[]) {
    if (!m || typeof m.provider !== "string" || typeof m.model !== "string" || !["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"].every(k => num(m[k])) || !(m.cost_usd === null || num(m.cost_usd)))
      throw new Error("vanity_stats day has a malformed models entry");
  }
  return true;
}

const UNITS = ["", "K", "M", "B"];
/** Compact token count: 999, 1K, 12.3K, 4.56M, 1.2B (three significant digits, carries over at rounding boundaries). */
export function formatTokens(n: number): string {
  let v = Math.abs(n), i = 0;
  if (v < 1000) return String(Math.round(v) * Math.sign(n));
  while (v >= 1000 && i < UNITS.length - 1) { v /= 1000; i++; }
  let r = Number(v.toPrecision(3));
  if (r >= 1000 && i < UNITS.length - 1) { r = Number((r / 1000).toPrecision(3)); i++; }
  return `${n < 0 ? "-" : ""}${r}${UNITS[i]}`;
}
/** API cost: $0.42, $12.30, $1,234 (whole dollars from $1000). */
export function formatCost(n: number): string {
  const v = Math.abs(n), sign = n < 0 ? "-" : "";
  if (Math.round(v * 100) / 100 >= 1000) return `${sign}$${Math.round(v).toLocaleString("en-US")}`;
  return `${sign}$${v.toFixed(2)}`;
}
export type TileFormat = "count" | "tokens" | "cost";
export function formatTileValue(format: TileFormat, v: number): string {
  return format === "tokens" ? formatTokens(v) : format === "cost" ? formatCost(v) : v.toLocaleString();
}
/** Delta text and trend for a tile versus the previous period; a change that rounds to nothing counts as unchanged. */
export function tileDelta(tile: Pick<Tile, "format" | "today" | "yesterday">, comparison: string | null): { text: string; trend: "up" | "down" | "flat" } {
  if (comparison === null) return { text: "", trend: "flat" };
  const diff = tile.today - tile.yesterday, abs = formatTileValue(tile.format, Math.abs(diff));
  if (diff === 0 || abs === formatTileValue(tile.format, 0)) return { text: `same as ${comparison}`, trend: "flat" };
  return { text: `${diff > 0 ? "+" : "−"}${abs} vs ${comparison}`, trend: diff > 0 ? "up" : "down" };
}
export function gridLevel(count: number, max: number): GridCell["level"] {
  if (count <= 0 || max <= 0) return 0;
  return Math.max(1, Math.min(4, Math.ceil((count / max) * 4))) as GridCell["level"];
}

/** Monday-first columns for `counts` (aligned with `win.dates`); trailing days of the current week are future cells. */
export function buildGrid(counts: readonly number[], win: Window, weeks = WEEKS) {
  const byKey = new Map(win.dates.map((d, i) => [dayKey(d), counts[i] ?? 0]));
  const last = dayKey(win.dates[win.dates.length - 1]);
  let max = 0, total = 0, busiest: { key: string; count: number } | null = null;
  const cols: GridCell[][] = [];
  for (let w = 0; w < weeks; w++) {
    const col: GridCell[] = [];
    for (let d = 0; d < 7; d++) {
      const date = new Date(win.firstMonday.getFullYear(), win.firstMonday.getMonth(), win.firstMonday.getDate() + w * 7 + d);
      const key = dayKey(date), future = key > last, count = future ? 0 : byKey.get(key) ?? 0;
      max = Math.max(max, count); total += count;
      if (count > 0 && (!busiest || count > busiest.count)) busiest = { key, count };
      col.push({ key, count, level: 0, future });
    }
    cols.push(col);
  }
  for (const col of cols) for (const c of col) c.level = gridLevel(c.count, max);
  return { weeks: cols, total, max, busiest };
}

/** Streaks over days where `active[i]` is true. The current streak may still be open: a quiet today does not reset it. */
export function streaks(active: readonly boolean[]) {
  let longest = 0, run = 0;
  for (const a of active) { run = a ? run + 1 : 0; longest = Math.max(longest, run); }
  let i = active.length - 1;
  if (i >= 0 && !active[i]) i--;
  let current = 0;
  while (i >= 0 && active[i]) { current++; i--; }
  return { current, longest };
}

export type Tile = { key: string; format: TileFormat; label: string; hint: string; today: number; yesterday: number; series: number[] };
export type VanityView = {
  tiles: Tile[];
  hours: number[];
  /** Label per `hours` bar for the monthly ranges (Past year / All time); null for the hourly and daily ranges. */
  bucketLabels: string[] | null;
  hourPeak: number;
  grid: ReturnType<typeof buildGrid>;
  streak: { current: number; longest: number };
  avgWords: number | null;
  windowMessages: number;
  windowWords: number;
  /** "claude-opus-4 81% · claude-haiku 15% · +1 more" for the selected range; null when there is no usage in it. */
  modelsLine: string | null;
};
type ModelTotal = { provider: string; model: string; tokens: number; costKnown: boolean };
const totalTokens = (m: Pick<ModelUsage, "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens">) => m.input_tokens + m.output_tokens + m.cache_read_tokens + m.cache_write_tokens;
/** Trim a trailing date suffix such as -20251001; nothing else is renamed. */
export const shortModel = (id: string) => id.replace(/-\d{8}$/, "");
function modelTotals(days: DayStats[]): ModelTotal[] {
  const by = new Map<string, ModelTotal>();
  for (const day of days) for (const m of day.models ?? []) {
    const key = `${m.provider}\u0000${m.model}`, t = by.get(key) ?? { provider: m.provider, model: m.model, tokens: 0, costKnown: true };
    t.tokens += totalTokens(m); t.costKnown &&= m.cost_usd !== null; by.set(key, t);
  }
  return [...by.values()].filter(m => m.tokens > 0).sort((a, b) => b.tokens - a.tokens);
}
function modelsLine(models: ModelTotal[]): string | null {
  const sum = models.reduce((a, m) => a + m.tokens, 0);
  if (sum <= 0) return null;
  const pct = (m: ModelTotal) => { const p = (m.tokens / sum) * 100; return p > 0 && p < 1 ? "<1%" : `${Math.round(p)}%`; };
  const top = models.slice(0, 3).map(m => `${shortModel(m.model)} ${pct(m)}`);
  return [...top, ...(models.length > 3 ? [`+${models.length - 3} more`] : [])].join(" · ");
}

/** Days covered by a daily range; Past year is 12 months and All time is every month there is data for (see `isMonthly`). */
export const ranges = { Today: 1, Yesterday: 1, "Past week": 7, "Past month": 30, "Past year": 365, "All time": Infinity } as const;
export type StatsRange = keyof typeof ranges;
/** Past year and All time are read from calendar-month buckets, not days. */
export const isMonthly = (range: StatsRange) => range === "Past year" || range === "All time";
/** Comparison wording per range; null when the range has nothing to compare against. */
export const comparisons: Record<StatsRange, string | null> = { Today: "yesterday", Yesterday: "previous day", "Past week": "previous week", "Past month": "previous 30 days", "Past year": "previous year", "All time": null };
const monthLabel = (d: Date) => d.toLocaleDateString(undefined, { month: "short", year: "numeric" });
const MAX_ALL_TIME_SERIES = 36;

export function computeView(stats: StatsResponse, win: Window, range: StatsRange = "Today"): VanityView {
  const d = stats.days, n = d.length;
  const monthly = isMonthly(range);
  const months = stats.months, allTime = stats.all_time;
  if (monthly && (!months || !allTime)) throw new Error(`"${range}" needs monthly stats, which this host did not send; update the host`);
  const mn = months?.length ?? 0;
  const firstActive = Math.max(0, (months ?? []).findIndex(x => x.owner_messages + x.threads_started + x.turns_completed > 0));
  const end = n - Number(range === "Yesterday"), length = monthly ? 0 : ranges[range];
  // `selected` / `previous` are the buckets summed into a tile; `seriesBuckets` feeds its sparkline and the bar chart.
  const selected = range === "All time" ? [allTime!] : range === "Past year" ? months!.slice(mn - 12) : d.slice(Math.max(0, end - length), end);
  const previous = range === "All time" ? [] : range === "Past year" ? months!.slice(mn - 24, mn - 12) : d.slice(Math.max(0, end - 2 * length), Math.max(0, end - length));
  const seriesBuckets = range === "All time" ? months!.slice(Math.max(firstActive, mn - MAX_ALL_TIME_SERIES)) : range === "Past year" ? selected : d.slice(Math.max(0, end - Math.max(length, 7)), end);
  const undatedMessages = range === "All time" ? stats.undated_owner_messages : 0, undatedThreads = range === "All time" ? stats.undated_threads : 0;
  const tile = (key: string, label: string, hint: string, pick: (x: DayStats) => number, format: TileFormat = "count", extra = 0): Tile => ({
    key, format, label, hint, today: selected.reduce((sum, day) => sum + pick(day), 0) + extra,
    yesterday: previous.reduce((sum, day) => sum + pick(day), 0),
    series: seriesBuckets.map(pick),
  });
  const undatedHint = (count: number, what: string) => count > 0 ? `; includes ${count.toLocaleString()} older ${what} with no timestamp (they can only be counted in All time)` : "";
  const projects = (days: DayStats[]) => new Set(days.flatMap(day => day.project_ids ?? [])).size;
  const active = d.map(x => x.owner_messages > 0);
  const windowMessages = d.reduce((a, x) => a + x.owner_messages, 0), windowWords = d.reduce((a, x) => a + x.owner_words, 0);
  const usage = stats.usageAvailable === true && selected.every(x => x.input_tokens !== undefined);
  const sent = (x: DayStats) => (x.input_tokens ?? 0) + (x.cache_read_tokens ?? 0) + (x.cache_write_tokens ?? 0);
  const models = usage ? modelTotals(selected) : [];
  const sentTotal = selected.reduce((a, x) => a + sent(x), 0), cached = selected.reduce((a, x) => a + (x.cache_read_tokens ?? 0), 0);
  const noCost = models.filter(m => !m.costKnown).map(m => `${m.provider} ${shortModel(m.model)}`);
  const costHint = noCost.length ? `Estimate at API list prices; excludes ${noCost.slice(0, 2).join(", ")}${noCost.length > 2 ? ` +${noCost.length - 2} more` : ""} (no price known)` : "Estimate at API list prices (what this usage would cost pay-as-you-go, not money spent)";
  const hours = monthly ? (range === "All time" ? months!.slice(firstActive) : selected).map(x => x.owner_messages) : length > 1 ? selected.map(day => day.owner_messages) : range === "Yesterday" ? stats.hours_today.slice(0, -24) : stats.hours_today.slice(-24);
  return {
    tiles: [
      tile("threads", "Threads started", `New threads you or a schedule started${undatedHint(undatedThreads, "threads")}`, x => x.threads_started, "count", undatedThreads),
      tile("messages", "Messages sent", `Messages you typed (excludes scheduled, trigger and wake messages)${undatedHint(undatedMessages, "messages")}`, x => x.owner_messages, "count", undatedMessages),
      tile("words", "Words sent", "Words in the messages you typed", x => x.owner_words),
      tile("turns", "Turns completed", "Agent turns that finished successfully", x => x.turns_completed),
      ...(selected.every(day => Array.isArray(day.project_ids)) ? [{
        ...tile("projects", "Projects", "Distinct projects with a thread started, message sent, or turn completed", day => day.project_ids?.length ?? 0),
        today: projects(selected), yesterday: projects(previous),
      }] : []),
      ...(usage ? [
        tile("tokens-sent", "Tokens sent", sentTotal > 0 ? `${Math.round((cached / sentTotal) * 100)}% from cache` : "No tokens sent in this range", sent, "tokens"),
        tile("tokens-generated", "Tokens generated", "Output tokens the models generated", x => x.output_tokens ?? 0, "tokens"),
        tile("cost", "API cost (est.)", costHint, x => x.cost_usd ?? 0, "cost"),
      ] : []),
    ],
    hours,
    bucketLabels: monthly ? (range === "All time" ? win.months.slice(firstActive) : win.months.slice(mn - 12)).map(monthLabel) : null,
    hourPeak: Math.max(0, ...hours),
    grid: buildGrid(d.map(x => x.owner_messages), win),
    streak: streaks(active),
    avgWords: windowMessages > 0 ? Math.round(windowWords / windowMessages) : null,
    windowMessages,
    windowWords,
    modelsLine: modelsLine(models),
  };
}
