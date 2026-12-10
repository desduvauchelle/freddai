import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StatsClient } from '../desktop/VanityStats';
import { computeView, dayKey, formatTileValue, tileDelta, statsWindow, type StatsResponse, type VanityView } from '../desktop/vanity-stats';

const REFRESH_MS = 5 * 60_000;
const MIN_GAP_MS = 30_000;
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const dayLabel = (key: string) => new Date(`${key}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

/** JSON contract consumed by the Swift and Kotlin dashboards. Field names are final. */
export type NativeStatsModel = {
  comparison: string;
  tiles: { label: string; value: string; delta: string; trend: 'up' | 'down' | 'flat'; series: number[] }[];
  grid: { title: string; total: string; weeks: number[][] };
  hours: { title: string; total: string; values: number[]; peak: number; firstLabel: string; lastLabel: string };
  extras: { label: string; value: string }[];
  note?: string;
};

/** Pure mapping from a computed view to the native model (range is always "Today" on mobile). */
export function buildNativeStats(view: VanityView, comparison: string, notes: string[] = []): NativeStatsModel {
  const extras = [
    { label: 'Current streak', value: plural(view.streak.current, 'day') },
    { label: 'Longest streak', value: plural(view.streak.longest, 'day') },
    view.grid.busiest && { label: 'Busiest day', value: `${dayLabel(view.grid.busiest.key).replace(/, \d{4}$/, '')} · ${view.grid.busiest.count.toLocaleString()}` },
    view.avgWords != null && { label: 'Avg words/message', value: String(view.avgWords) },
    view.modelsLine && { label: 'Models', value: view.modelsLine },
  ].filter((e): e is { label: string; value: string } => !!e);
  return {
    comparison,
    tiles: view.tiles.map(t => {
      const { text, trend } = tileDelta(t, comparison);
      return { label: t.label, value: formatTileValue(t.format, t.today), delta: text, trend, series: t.series };
    }),
    grid: {
      title: 'Messages · 26 weeks',
      total: plural(view.grid.total, 'message'),
      weeks: view.grid.weeks.map(week => week.map(c => c.future ? -1 : c.level)),
    },
    hours: { title: 'Your messages today', total: plural(view.hours.reduce((a, b) => a + b, 0), 'message'), values: view.hours, peak: view.hourPeak, firstLabel: '00:00', lastLabel: '23:00' },
    extras,
    ...(notes.length ? { note: notes.join('\n') } : {}),
  };
}

/** Notes shown under the stats; failures are always surfaced. */
export function statsNotes(stats: StatsResponse, statsError: string | null): string[] {
  return [
    statsError && `Stats refresh failed: ${statsError}`,
    stats.undated_owner_messages > 0 && `${stats.undated_owner_messages.toLocaleString()} older messages have no timestamp`,
  ].filter((n): n is string => !!n);
}

/** Same fetch/refresh behaviour as VanityStats, but returns the model for the native dashboard (null when disabled). */
export function useNativeStats(client: StatsClient | undefined, threads: readonly { updated?: number }[], now: number, enabled: boolean): NativeStatsModel | null {
  const today = dayKey(new Date(now));
  const win = useMemo(() => {
    const window = statsWindow(now);
    const yesterday = statsWindow(window.dates.at(-2)!.getTime(), 1);
    return { ...window, hourStarts: [...yesterday.hourStarts.slice(0, 24), ...window.hourStarts] };
  }, [today]); // eslint-disable-line react-hooks/exhaustive-deps -- boundaries only change when the local day does
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [statsError, setStatsError] = useState<string | null>(null);
  const lastRun = useRef(0);
  const inflight = useRef(0);
  const active = enabled && !!client;

  const refresh = useCallback(() => {
    if (!client) return;
    lastRun.current = Date.now();
    const run = ++inflight.current;
    client.stats(win).then(s => { if (run === inflight.current) { setStats(s); setStatsError(null); } }, e => { if (run === inflight.current) setStatsError(errorText(e)); });
  }, [client, win]);

  useEffect(() => { if (!active) return; refresh(); const timer = setInterval(refresh, REFRESH_MS); return () => clearInterval(timer); }, [active, refresh]);
  const activity = useMemo(() => threads.reduce((a, s) => Math.max(a, s.updated || 0), 0) + threads.length, [threads]);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (!active) return;
    const timer = setTimeout(refresh, Math.max(1_000, MIN_GAP_MS - (Date.now() - lastRun.current)));
    return () => clearTimeout(timer);
  }, [activity, refresh, active]);

  const view = useMemo(() => stats ? computeView(stats, win, 'Today') : null, [stats, win]);
  return useMemo(() => {
    if (!active) return null;
    const empty = (note: string): NativeStatsModel => ({ comparison: 'yesterday', tiles: [], grid: { title: '', total: '', weeks: [] }, hours: { title: '', total: '', values: [], peak: 0, firstLabel: '', lastLabel: '' }, extras: [], note });
    if (!stats || !view) return empty(statsError ? `Stats unavailable: ${statsError}` : 'Loading stats…');
    return buildNativeStats(view, 'yesterday', statsNotes(stats, statsError));
  }, [active, stats, view, statsError]);
}
