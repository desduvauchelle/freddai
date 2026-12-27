import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { SettingsUsage } from './SettingsUsage';
import { settingsUsageAccounts } from './settings-usage';
import { SETTINGS_USAGE_FAKE_SECRET, settingsUsageFixture } from './fixture-client';

afterEach(cleanup);
const now = Date.UTC(2026, 11, 23, 12, 0, 30);
const fixture = settingsUsageFixture(now);
const rows = () => settingsUsageAccounts(fixture.productUsage, fixture.accounts, now);
const row = (id: string) => rows().find(r => r.id === id)!;

it('lists every configured account across providers, in the Mac’s order, each named with its provider', () => {
  expect(rows().map(r => `${r.product} · ${r.name}`)).toEqual([
    'Claude Code · Personal', 'Codex · Work', 'Claude Code · Team', 'Copilot CLI · Side projects', 'Antigravity CLI · Lab', 'Codex · Old plan', 'Ollama · Local', 'OpenRouter · Router']);
});

it('shows a current reading with every window, its kind, percentage, reset time and when it was checked', () => {
  const r = row('claude-personal');
  expect(r.state).toBe('current');
  expect(r.badge).toBeNull();
  expect(r.windows.map(w => `${w.label} | ${w.percent}`)).toEqual(['Session | 61% left', 'All models · weekly | 88% left', 'Fable only · weekly | 40% left']);
  expect(r.windows[0].reset).toMatch(/^Resets \d\d:\d\d · in 2h$/);
  expect(r.windows[1].reset).toMatch(/· in 3 days$/);
  expect(r.freshness).toBe('Updated just now');
});

it('marks an old reading as last known, says how old it is and why, and keeps its numbers', () => {
  const r = row('codex-work');
  expect(r.state).toBe('stale');
  expect(r.badge).toBe('Last known');
  expect(r.freshness).toBe('Last known reading · checked 3h ago');
  expect(r.status).toBe('The latest check did not get through.');
  expect(r.windows.map(w => w.percent)).toEqual(['23% left', '12% left']);
});

it('goes stale by age alone after five minutes without a newer reading', () => {
  const later = settingsUsageAccounts(fixture.productUsage, fixture.accounts, now + 6 * 60000).find(r => r.id === 'claude-personal')!;
  expect(later.state).toBe('stale');
  expect(later.freshness).toBe('Last known reading · checked 6m ago');
  expect(later.status).toBe('Waiting for a newer reading from your Mac.');
});

it('drops windows that have reset since an old reading instead of showing their old numbers', () => {
  const later = settingsUsageAccounts(fixture.productUsage, fixture.accounts, now + 3 * 3600000).find(r => r.id === 'codex-work')!;
  expect(later.windows.map(w => w.label)).toEqual(['Weekly']);
});

it('shows signed-out, unavailable and not-yet-read accounts as words, never as a percentage', () => {
  for (const [id, state, badge] of [['claude-team', 'signed-out', 'Signed out'], ['copilot-side', 'unavailable', 'Unavailable'], ['antigravity-lab', 'retrieving', 'Waiting']] as const) {
    const r = row(id);
    expect([r.state, r.badge, r.windows.length, r.freshness]).toEqual([state, badge, 0, null]);
    expect(r.spoken).not.toMatch(/\d+%/);
  }
  expect(row('claude-team').status).toMatch(/^Signed out\. Sign in to this account again on your Mac/);
  expect(row('copilot-side').status).toMatch(/^Usage unavailable\./);
});

it('never shows a missing percentage as zero, and shows a real zero as zero', () => {
  const r = row('codex-old');
  expect(r.disabled).toBe(true);
  expect(r.windows.map(w => [w.remaining, w.percent])).toEqual([[0, '0% left'], [null, 'Not reported']]);
  expect(r.windows[1].reset).toBe('No reset time reported');
});

it('explains accounts without a usage limit', () => {
  expect(row('ollama-local')).toMatchObject({ state: 'unmetered', windows: [] });
  expect(row('ollama-local').status).toMatch(/^Unlimited/);
  expect(row('openrouter-main').status).toMatch(/^Pay per use/);
});

it('gives an account the usage list does not carry yet its own row', () => {
  const only = settingsUsageAccounts([], [{ id: 'x', name: 'New', provider: 'claude' }], now);
  expect(only).toMatchObject([{ id: 'x', product: 'Claude Code', state: 'retrieving' }]);
});

it('renders one labelled entry per account, with no raw provider error or secret anywhere', () => {
  // The component reads the real clock, so this render uses readings taken now.
  const live = settingsUsageFixture();
  const { container } = render(<SettingsUsage products={live.productUsage} accounts={live.accounts} connected />);
  const list = screen.getByRole('list', { name: 'Usage by assistant account' });
  expect(within(list).getAllByRole('listitem')).toHaveLength(8);
  expect(screen.getByText('8 assistant accounts on your Mac')).toBeTruthy();
  expect(within(screen.getByTestId('settings-usage-codex-old')).getByText('Turned off')).toBeTruthy();
  expect(screen.getByTestId('settings-usage-claude-team').getAttribute('aria-label')).toContain('Claude Code, Team. Signed out');
  // A bar is drawn only for a reported percentage.
  expect(screen.getByTestId('settings-usage-codex-old').querySelectorAll('.settings-usage-bar')).toHaveLength(1);
  expect(screen.getByTestId('settings-usage-copilot-side').querySelectorAll('.settings-usage-bar')).toHaveLength(0);
  expect(container.innerHTML).not.toContain(SETTINGS_USAGE_FAKE_SECRET);
  expect(container.innerHTML).not.toMatch(/Bearer|HTTP 500/);
  expect(screen.queryByRole('status')).toBeNull();
});

it('says so when the Mac is not connected or has no accounts', () => {
  render(<SettingsUsage products={[]} accounts={[]} connected={false} />);
  expect(screen.getByRole('status').textContent).toBe('Your Mac is not connected. These are the last readings it sent.');
  expect(screen.getByText('No assistant accounts are set up on your Mac yet.')).toBeTruthy();
  cleanup();
  render(<SettingsUsage connected loaded={false} />);
  expect(screen.getByText('Waiting for your Mac to send its accounts.')).toBeTruthy();
});
