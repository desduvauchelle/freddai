import { expect, it } from 'vitest';
import { accountUsageView } from './useAccountUsage';

const now = Date.UTC(2026, 10, 10, 12, 0, 0);
const week = { label: 'Week', window: 'weekly', used_percent: 32, resets_at: Math.floor((now + 5 * 86400000) / 1000) };

it('stale usage says how old it is in the visible text, aria and hover detail', () => {
  const v = accountUsageView({ id: 'a', provider: 'claude' }, { usage: { checked_at: now - 10 * 60000, windows: [week] } } as never, now);
  expect(v.stale).toBe(true);
  expect(v.rows[0].text).toBe('68% left · 5 days · 10m old');
  expect(v.text).toBe('68% left · 5 days · 10m old');
  expect(v.ariaText).toContain('last known');
  expect(v.detail).toContain('Last known reading');
});
it('fresh usage has no freshness wording anywhere', () => {
  const v = accountUsageView({ id: 'a', provider: 'claude' }, { usage: { checked_at: now, windows: [week] } } as never, now);
  expect(v.stale).toBe(false);
  expect(`${v.text}${v.ariaText}${v.detail}`).not.toMatch(/last known/i);
});
it('error entries still surface the error path', () => {
  const v = accountUsageView({ id: 'a', provider: 'claude' }, { error: 'Usage request timed out' } as never, now);
  expect(v.isError).toBe(true);
  expect(v.error).toBe('Usage request timed out');
  expect(v.text).toBe('Usage timed out');
});
const limited = 'Claude is limiting how often usage can be checked (HTTP 429). This is not your plan limit, and the agent can still be used.';
it('a limited usage check with an older reading keeps the reading, its age and the reason', () => {
  const v = accountUsageView({ id: 'a', provider: 'claude' }, { usage: { checked_at: now - 6 * 3600000, windows: [week] }, error: limited } as never, now);
  expect(v.text).toBe('68% left · 5 days · 6h old');
  expect(v.detail).toContain('not your plan limit');
  expect(v.exhausted).toBe(false);
});
it('an old reading is dropped once its window has reset: neither "resetting now" for hours nor a false limit', () => {
  const past = { ...week, used_percent: 100, resets_at: Math.floor(now / 1000) - 60 };
  const old = { checked_at: now - 6 * 3600000, windows: [past] };
  const v = accountUsageView({ id: 'a', provider: 'claude' }, { usage: old, error: limited } as never, now);
  expect([v.text, v.remaining, v.exhausted]).toEqual(['Usage check paused · agent works', null, false]);
  expect(accountUsageView({ id: 'a', provider: 'claude' }, { usage: old } as never, now).text).toBe('Waiting for usage after the reset');
});
