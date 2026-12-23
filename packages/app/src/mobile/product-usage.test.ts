import { expect, it } from 'vitest';
import { productUsageCards } from './product-usage';
const now = Date.UTC(2026, 10, 10, 12, 0, 0);
const sec = (ms: number) => Math.floor((now + ms) / 1000);
it('marks a recent reading stale immediately when refresh fails and exposes the reason', () => {
  const [card] = productUsageCards([{id:'a',name:'Work',provider:'codex',color:'blue',error:'Reconnect this account',usage:{checked_at:1000,windows:[{label:'Week',used_percent:20,resets_at:2000}]}}],1001);
  expect(card.remaining).toBe(80);
  expect(card.stale).toBe(true);
  expect(card.details).toContain('Reconnect this account');
  expect(card.details).toContain('Last known reading');
  expect(card.reset).not.toMatch(/last known/i);
});
it('distinguishes unsupported providers from a temporary missing reading', () => {
  const [card] = productUsageCards([{id:'a',name:'Work',provider:'antigravity',color:'blue',error:'Usage is not supported'}]);
  expect(card.status).toBe('Usage not supported');
  expect(card.capacity).toBe('Usage not supported');
});
it('splits Claude usage into labelled session and weekly rows', () => {
  const [card] = productUsageCards([{id:'c',name:'Me',provider:'claude',color:'blue',usage:{checked_at:now,windows:[
    {label:'Session',window:'session',used_percent:39,resets_at:sec(3 * 3600000)},
    {label:'All models',window:'weekly',used_percent:12,resets_at:sec(2 * 86400000)},
    {label:'Fable only',window:'weekly',used_percent:11,resets_at:sec(2 * 86400000)}]}}], now);
  expect(card.session).toBe('61% left · 3h');
  expect(card.weekly).toBe('88% left · 2 days');
  expect(card.sessionRemaining).toBe(61);
  expect(card.weeklyRemaining).toBe(88);
  expect(card.remaining).toBe(88);
  expect(card.reset).toBe("2 days");
  expect(card.summary).toBe('88% left · 2 days');
  expect(card.status).toBeNull();
  expect(card.stale).toBe(false);
  expect(card.details.split('\n')).toContainEqual(expect.stringMatching(/^Session · 61% left · resets/));
});
it('shows a short reason when Codex sign-in expired', () => {
  const [card] = productUsageCards([{id:'x',name:'Work',provider:'codex',color:'blue',error:'Codex sign-in expired. Reconnect this account in Manage accounts.'}], now);
  expect(card.status).toBe('Sign-in expired · reconnect');
  expect(card.capacity).toBe('Sign-in expired · reconnect');
  expect(card.session).toBeNull();
  expect(card.weekly).toBeNull();
});
it('uses desktop countdown text and distinguishes loading from unavailable usage', () => {
  for (const [duration, expected] of [[2 * 86400000, '2 days'], [3 * 3600000, '3h'], [45 * 60000, '45m']] as const) {
    const [card] = productUsageCards([{ id: 'a', name: 'Work', provider: 'codex', color: 'blue', usage: { checked_at: now, windows: [{ label: 'Week', used_percent: 41, resets_at: sec(duration) }] } }], now);
    expect(card.summary).toBe(`59% left · ${expected}`);
    expect(card.summary).not.toMatch(/resets (Mon|Tue|Wed|Thu|Fri|Sat|Sun)/);
  }
  expect(productUsageCards([{ id: 'a', name: 'Work', provider: 'claude', color: 'blue' }], now)[0].summary).toBe('Retrieving usage');
});
it('keeps Ollama unlimited before and after an unsupported usage response', () => {
  for (const error of [undefined, 'Usage is not supported']) {
    const [card] = productUsageCards([{ id: 'local', name: 'Local', provider: 'ollama', color: 'blue', error }]);
    expect(card).toMatchObject({ summary: 'Unlimited', remaining: 100, details: 'Unlimited', stale: false, exhausted: false });
  }
});
