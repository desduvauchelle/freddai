import { expect, it } from 'vitest';
import { agentPickerFixture } from './fixture-client';
import { assistantUsageViews } from './native-home';

it('labels stale usage and preserves unavailable accounts without inventing capacity', () => {
  const views = assistantUsageViews([{ id: 'a', name: 'Work', provider: 'codex', color: 'green', error: 'offline', usage: { checked_at: 1, windows: [{ label: 'Week', used_percent: 25, resets_at: Math.floor((Date.now() + 86400000) / 1000) }] } }, { id: 'b', name: 'Other', provider: 'claude', color: 'red' }]);
  expect(views.get('a')?.text).toMatch(/^75% left · /);
  expect(views.get('a')?.text).not.toMatch(/last known/i);
  expect(views.get('a')?.stale).toBe(true);
  expect(views.get('b')?.remaining).toBeNull();
  expect(views.get('b')?.text).not.toContain('100%');
});

it('gives every agent row its usage, reset and age columns', () => {
  const views = assistantUsageViews(agentPickerFixture());
  const usage = (id: string) => views.get(id)?.columns;
  expect(usage('claude-personal')).toMatchObject({ bar: 88, amount: '88% left', age: '' });
  expect(usage('claude-studio')).toMatchObject({ bar: 57, amount: '57% left', age: '2h old' });
  expect(usage('claude-studio')?.reset).toMatch(/^resets \w{3} \d\d:\d\d$/);
  // The week has room, but the used-up session is what blocks this agent.
  expect(usage('claude-team')).toMatchObject({ bar: 0, amount: '0% left this session', age: '' });
  expect(usage('codex-side')).toEqual({ bar: null, amount: 'Sign-in expired · reconnect', reset: '', age: '' });
  expect(usage('ollama-local')).toEqual({ bar: null, amount: 'Unlimited', reset: '', age: '' });
});
