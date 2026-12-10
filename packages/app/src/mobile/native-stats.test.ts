import { describe, expect, it } from 'vitest';
import { computeView, statsWindow, type StatsResponse } from '../desktop/vanity-stats';
import { buildNativeStats, statsNotes } from './native-stats';

const NOW = new Date(2026, 10, 19, 15, 30).getTime();
const win = statsWindow(NOW);
const n = win.dates.length;
const day = (o: Partial<StatsResponse['days'][number]> = {}) => ({ threads_started: 0, owner_messages: 0, owner_words: 0, turns_completed: 0, ...o });
const stats = (over: Record<number, Partial<StatsResponse['days'][number]>> = {}, hours = new Array<number>(24).fill(0)): StatsResponse =>
  ({ days: Array.from({ length: n }, (_, i) => day(over[i])), hours_today: hours, undated_threads: 0, undated_owner_messages: 0, inferred_threads: 0, inferred_messages: 0 });

describe('buildNativeStats', () => {
  const hours = new Array<number>(24).fill(0); hours[9] = 3; hours[10] = 2;
  const s = stats({ [n - 1]: { owner_messages: 1234, owner_words: 2468 }, [n - 2]: { owner_messages: 1230, owner_words: 100 } }, hours);
  const model = buildNativeStats(computeView(s, win, 'Today'), 'yesterday');

  it('formats tiles with delta and trend', () => {
    const t = model.tiles.find(x => x.value === '1,234')!;
    expect(t.delta).toBe('+4 vs yesterday');
    expect(t.trend).toBe('up');
    expect(model.tiles.some(x => x.delta === 'same as yesterday' && x.trend === 'flat')).toBe(true);
  });
  it('maps grid with -1 for future cells', () => {
    expect(model.grid.title).toBe('Messages · 26 weeks');
    expect(model.grid.weeks).toHaveLength(26);
    expect(model.grid.weeks[25][4]).toBe(-1);
    expect(model.grid.weeks[25][3]).toBe(4);
    expect(model.grid.total).toMatch(/messages$/);
  });
  it('maps hours and extras', () => {
    expect(model.hours).toMatchObject({ title: 'Your messages today', total: '5 messages', peak: 3, firstLabel: '00:00', lastLabel: '23:00' });
    expect(model.hours.values).toHaveLength(24);
    expect(model.extras.map(e => e.label)).toEqual(expect.arrayContaining(['Current streak', 'Longest streak', 'Busiest day', 'Avg words/message']));
    expect(model.note).toBeUndefined();
  });
  it('joins notes', () => {
    const m = buildNativeStats(computeView(s, win, 'Today'), 'yesterday', statsNotes({ ...s, undated_owner_messages: 2 }, 'boom'));
    expect(m.grid.title).toBe('Messages · 26 weeks');
    expect(m.note).toBe('Stats refresh failed: boom\n2 older messages have no timestamp');
  });
});

describe('buildNativeStats usage', () => {
  it('formats token and cost tiles and adds the models line', () => {
    const m = { provider: 'claude', model: 'claude-opus-4-20251001', input_tokens: 1000, output_tokens: 500, cache_read_tokens: 9000, cache_write_tokens: 0, cost_usd: 1.5 };
    const s: StatsResponse = { ...stats({ [n - 1]: { project_ids: ['p'], input_tokens: 1000, output_tokens: 500, cache_read_tokens: 9000, cache_write_tokens: 0, cost_usd: 1.5, models: [m] } }), usageAvailable: true };
    const model = buildNativeStats(computeView(s, win, 'Today'), 'yesterday');
    expect(model.tiles.map(t => t.label).slice(-3)).toEqual(['Tokens sent', 'Tokens generated', 'API cost (est.)']);
    expect(model.tiles.at(-3)).toMatchObject({ value: '10K', delta: '+10K vs yesterday', trend: 'up' });
    expect(model.tiles.at(-1)).toMatchObject({ value: '$1.50', delta: '+$1.50 vs yesterday' });
    expect(model.tiles).toHaveLength(8);
    expect(model.extras).toContainEqual({ label: 'Models', value: 'claude-opus-4 100%' });
  });
  it('omits usage tiles and models when unavailable', () => {
    const model = buildNativeStats(computeView(stats(), win, 'Today'), 'yesterday');
    expect(model.tiles.some(t => t.label === 'Tokens sent')).toBe(false);
    expect(model.extras.some(e => e.label === 'Models')).toBe(false);
  });
});
