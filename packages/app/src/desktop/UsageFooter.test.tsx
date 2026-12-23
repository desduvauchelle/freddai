import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { resetAccountUsage } from './useAccountUsage';
import { UsageFooter } from './UsageFooter';
import type { Account } from './types';

const start = new Date(2026, 11, 16, 12, 0, 0).getTime();
const providers: Account[] = [
  { id: 'c', name: 'Personal', provider: 'claude', color: 'orange' },
  { id: 'x', name: 'Work', provider: 'codex', color: 'blue' },
  { id: 'g', name: 'Lab', provider: 'antigravity', color: 'green' },
];
const weekly = (offsetMs: number | null) => ({ usage: { windows: [{ label: 'Weekly', window: 'weekly' as const, used_percent: 40, resets_at: offsetMs === null ? null : (start + offsetMs) / 1000 }], checked_at: start } });
const text = (id: string) => screen.getAllByText(/left ·/)[providers.findIndex(a => a.id === id)].textContent;

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(start); });
afterEach(() => { cleanup(); resetAccountUsage(); vi.useRealTimers(); });

it('formats every provider the same way across the thresholds', () => {
  resetAccountUsage({ c: weekly(72 * 3600000), x: weekly(27 * 3600000 + 5 * 60000), g: weekly(38 * 60000 + 10000) });
  render(<UsageFooter accounts={providers} onOpen={() => {}}/>);
  expect(text('c')).toBe('60% left · 3 days');
  expect(text('x')).toBe('60% left · 27h');
  expect(text('g')).toBe('60% left · 38m');
});

it('ticks down while the footer stays open: 48h → 47h, 1h → 59m, 1m → <1m → resetting now', () => {
  resetAccountUsage({ c: weekly(48 * 3600000 + 20000), x: weekly(3600000 + 20000), g: weekly(60000 + 20000) });
  render(<UsageFooter accounts={providers} onOpen={() => {}}/>);
  expect([text('c'), text('x'), text('g')]).toEqual(['60% left · 2 days', '60% left · 1h', '60% left · 1m']);
  act(() => { vi.advanceTimersByTime(30000); });
  expect([text('c'), text('x'), text('g')]).toEqual(['60% left · 47h', '60% left · 59m', '60% left · <1m']);
  act(() => { vi.advanceTimersByTime(60000); });
  expect(text('g')).toBe('60% left · resetting now');
});

it('shows a missing reset time gracefully', () => {
  resetAccountUsage({ c: weekly(null) });
  render(<UsageFooter accounts={[providers[0]]} onOpen={() => {}}/>);
  expect(screen.getByText(/left ·/).textContent).toBe('60% left · reset unknown');
});
