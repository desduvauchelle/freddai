import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Session } from "./types";
import { comparisons, computeView, formatTileValue, isMonthly, ranges, tileDelta, type StatsRange, dayKey, parseStats, statsWindow, type GridCell, type StatsResponse, type Tile as TileData, type Window } from "./vanity-stats";
import "./vanity-stats.css";

const REFRESH_MS = 5 * 60_000;
const MIN_GAP_MS = 30_000;
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const hourLabel = (h: number) => `${String(h).padStart(2, "0")}:00`;
const dayLabel = (key: string) => new Date(`${key}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type StatsClient = {
  stats: (win: Window) => Promise<StatsResponse>;
};
export const tauriStatsClient: StatsClient = {
  stats: async win => parseStats(await invoke("vanity_stats", { dayStarts: win.dayStarts, hourStarts: win.hourStarts, monthStarts: win.monthStarts }), win.dates.length),
};

function Spark({ series }: { series: number[] }) {
  const top = Math.max(1, ...series);
  return <span className="vanity-spark" aria-hidden="true">{series.map((v, i) => <i key={i} data-today={i === series.length - 1 ? "true" : undefined} data-empty={v === 0 ? "true" : undefined} style={{ height: v ? `${Math.max(12, (v / top) * 100)}%` : undefined }} />)}</span>;
}

function Tile({ tile, comparison }: { tile: TileData; comparison: string | null }) {
  const { text: delta, trend } = tileDelta(tile, comparison);
  return <div className="vanity-tile" title={tile.hint}>
    <span className="vanity-tile-value">{formatTileValue(tile.format, tile.today)}</span>
    <span className="vanity-tile-label">{tile.label}</span>
    <span className="vanity-tile-foot">{delta ? <span className="vanity-delta" data-trend={trend === "flat" ? undefined : trend}>{delta}</span> : <span className="vanity-delta">all time</span>}<Spark series={tile.series} /></span>
  </div>;
}

function Grid({ weeks, noun, label }: { weeks: GridCell[][]; noun: [string, string]; label: string }) {
  const cell = 13, gap = 4, step = cell + gap, width = weeks.length * step - gap, height = 7 * step - gap;
  return <svg className="vanity-grid" viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label={label}>
    {weeks.map((col, w) => col.filter(c => !c.future).map(c => {
      const d = weeks[w].indexOf(c);
      return <rect key={c.key} className="vanity-cell" data-level={c.level} x={w * step} y={d * step} width={cell} height={cell} rx={2}>
        <title>{`${dayLabel(c.key)}: ${plural(c.count, noun[0], noun[1])}`}</title>
      </rect>;
    }))}
  </svg>;
}

function Hours({ hours, peak, labels, description }: { hours: number[]; peak: number; labels: string[]; description: string }) {
  const top = Math.max(1, peak);
  return <div className="vanity-hours" role="img" aria-label={description}>
    {hours.map((n, h) => <span key={h} className="vanity-bar" data-empty={n === 0 ? "true" : undefined} style={{ height: n ? `${Math.max(6, (n / top) * 100)}%` : undefined }} title={`${labels[h]}: ${plural(n, "message")}`} />)}
  </div>;
}

export function VanityStats({ sessions, now, client = tauriStatsClient }: { sessions: readonly Pick<Session, "updated">[]; now?: number; client?: StatsClient }) {
  const [range, setRange] = useState<StatsRange>("Today");
  const clock = now ?? Date.now();
  const today = dayKey(new Date(clock));
  const win = useMemo(() => {
    const window = statsWindow(clock);
    const yesterday = statsWindow(window.dates.at(-2)!.getTime(), 1);
    return { ...window, hourStarts: [...yesterday.hourStarts.slice(0, 24), ...window.hourStarts] };
  }, [today]); // eslint-disable-line react-hooks/exhaustive-deps -- boundaries only change when the local day does
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [statsError, setStatsError] = useState<string | null>(null);
  const lastRun = useRef(0);
  const inflight = useRef(0);

  const refresh = useCallback(() => {
    lastRun.current = Date.now();
    const run = ++inflight.current;
    client.stats(win).then(s => { if (run === inflight.current) { setStats(s); setStatsError(null); } }, e => { if (run === inflight.current) setStatsError(errorText(e)); });
  }, [client, win]);

  // Fetch on mount and when the day changes, then every few minutes.
  useEffect(() => { refresh(); const timer = setInterval(refresh, REFRESH_MS); return () => clearInterval(timer); }, [refresh]);
  // New thread activity (the home view's session list changed) refreshes the numbers, at most every 30 s.
  const activity = useMemo(() => sessions.reduce((a, s) => Math.max(a, s.updated || 0), 0) + sessions.length, [sessions]);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const timer = setTimeout(refresh, Math.max(1_000, MIN_GAP_MS - (Date.now() - lastRun.current)));
    return () => clearTimeout(timer);
  }, [activity, refresh]);

  const view = useMemo(() => stats ? computeView(stats, win, range) : null, [stats, win, range]);

  if (!stats || !view) return <div className="vanity-stats" aria-label="Vanity stats">
    {statsError ? <p className="vanity-note vanity-note--error" title={statsError}>Stats unavailable: {statsError}</p> : <p className="vanity-note">Loading stats…</p>}
  </div>;

  const notes = [
    statsError && { text: `Stats refresh failed: ${statsError}`, title: statsError, error: true },
    stats.undated_owner_messages > 0 && { text: `${stats.undated_owner_messages.toLocaleString()} older messages have no timestamp`, title: "Messages from before timestamps were recorded cannot be placed on a day, so they are not counted anywhere.", error: false },
  ].filter((n): n is { text: string; title: string; error: boolean } => !!n);
  const extras = [
    { label: "Current streak", value: plural(view.streak.current, "day") },
    { label: "Longest streak", value: plural(view.streak.longest, "day") },
    view.grid.busiest && { label: "Busiest day", value: `${dayLabel(view.grid.busiest.key).replace(/, \d{4}$/, "")} · ${view.grid.busiest.count.toLocaleString()}` },
    view.avgWords != null && { label: "Avg words/message", value: String(view.avgWords) },
    view.modelsLine && { label: "Models", value: view.modelsLine },
  ].filter((e): e is { label: string; value: string } => !!e);
  const monthly = isMonthly(range);
  const daily = monthly || ranges[range] > 1;
  const labels = view.bucketLabels ?? (daily ? win.dates.slice(-ranges[range]).map(date => date.toLocaleDateString(undefined, {month:"short", day:"numeric"})) : view.hours.map((_, i) => hourLabel(i)));
  const comparison = comparisons[range];
  const bucketNoun = monthly ? "month" : "day";
  const todayMessages = view.hours.reduce((a, b) => a + b, 0);
  return <div className="vanity-stats" aria-label="Vanity stats">
    <div className="home-section-title vanity-heading"><span>Stats</span><div className="vanity-ranges" role="group" aria-label="Stats time range">{(Object.keys(ranges) as StatsRange[]).map(label => <button type="button" key={label} aria-pressed={label === range} disabled={isMonthly(label) && !stats?.months} title={isMonthly(label) && !stats?.months ? "This host does not send monthly stats; update it to enable this range" : undefined} onClick={() => setRange(label)}>{label}</button>)}</div></div>
    <div className="vanity-tiles">{view.tiles.map(t => <Tile key={t.key} tile={t} comparison={comparison} />)}</div>
    <div className="vanity-charts">
      <div className="vanity-panel vanity-panel-grid">
        <div className="vanity-panel-head">
          <span>Messages · 26 weeks</span>
          <span>{plural(view.grid.total, "message")}</span>
        </div>
        <Grid weeks={view.grid.weeks} noun={["message", "messages"]} label="Messages you sent per day over the last 26 weeks" />
        <div className="vanity-legend" aria-hidden="true"><span>Less</span>{[0, 1, 2, 3, 4].map(l => <i key={l} className="vanity-cell-key" data-level={l} />)}<span>More</span></div>
      </div>
      <div className="vanity-panel vanity-panel-hours">
        <div className="vanity-panel-head"><span>Your messages {range.toLowerCase()}</span><span>{plural(todayMessages, "message")}</span></div>
        <Hours hours={view.hours} peak={view.hourPeak} labels={labels} description={`Your messages by ${daily ? bucketNoun : "hour"} · ${range}`} />
        <div className="vanity-axis" aria-hidden="true" style={{ gridTemplateColumns: `repeat(${labels.length}, minmax(0, 1fr))` }}>
          {(daily ? [0, labels.length - 1] : [0, 6, 12, 18, 23]).map(index =>
            <span key={index} data-date={daily || undefined} style={{ gridColumn: index + 1 }}>{daily ? labels[index] : String(index).padStart(2, "0")}</span>
          )}
        </div>
      </div>
    </div>
    <dl className="vanity-extras">{extras.map(e => <div key={e.label}><dt>{e.label}</dt><dd>{e.value}</dd></div>)}</dl>
    {notes.map(n => <p key={n.text} className={`vanity-note${n.error ? " vanity-note--error" : ""}`} title={n.title}>{n.text}</p>)}
  </div>;
}
