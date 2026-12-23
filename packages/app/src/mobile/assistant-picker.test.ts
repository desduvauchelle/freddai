import { expect, it } from 'vitest';
import { assistantUsageViews, chooseAssistantSettings, modelOptions } from './native-home';

it('shows account-specific usage and thinking details in the native picker', async () => {
  const now = Date.now();
  const products = [{ id: 'a', name: 'Work', provider: 'codex', color: 'green', usage: { checked_at: now, windows: [{ label: 'Week', used_percent: 20, resets_at: Math.floor((now + 86400000) / 1000) }] } }];
  const result = await chooseAssistantSettings(async (_, options) => {
    expect(options[0].detail).toContain('80% left');
    expect(options[0].children?.[0].detail).toContain('thinking');
    expect(options[0].children?.find(o => o.label === 'Custom')?.detail).toBe('Pick a model and thinking');
    return options[0].children![0].id;
  }, [{ id: 'a', name: 'Work', provider: 'codex' }], 'a', false, {}, products);
  expect(result?.agent).toBe('a');
  expect(assistantUsageViews(products).get('a')?.remaining).toBe(80);
});

it('labels stale usage and preserves unavailable accounts without inventing capacity', () => {
  const views = assistantUsageViews([{ id: 'a', name: 'Work', provider: 'codex', color: 'green', error: 'offline', usage: { checked_at: 1, windows: [{ label: 'Week', used_percent: 25, resets_at: Math.floor((Date.now() + 86400000) / 1000) }] } }, { id: 'b', name: 'Other', provider: 'claude', color: 'red' }]);
  expect(views.get('a')?.text).toMatch(/^75% left · /);
  expect(views.get('a')?.text).not.toMatch(/last known/i);
  expect(views.get('a')?.stale).toBe(true);
  expect(views.get('b')?.remaining).toBeNull();
  expect(views.get('b')?.text).not.toContain('100%');
  expect(modelOptions('claude', []).every(o => !!o.detail)).toBe(true);
});

it('switches native assistants directly while retaining Smart', async () => {
  const agents = [{ id: 'a', name: 'First', provider: 'codex' }, { id: 'b', name: 'Second', provider: 'claude' }];
  const result = await chooseAssistantSettings(async (_, options) => {
    const target = options.find(option => option.id === 'b')!;
    expect(target.children).toBeUndefined();
    return target.id;
  }, agents, 'a', false, {}, [], 'freddai-level:smart');
  expect(result).toEqual({ agent: 'b', model: 'freddai-level:smart' });
});
