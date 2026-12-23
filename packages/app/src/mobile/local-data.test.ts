import { beforeEach, expect, it } from 'vitest';
import { clearAllViewCaches, companionScope, createMemoryViewCacheInvoke, createViewCache } from '../cache';
import { clearLocalCompanionData } from './local-data';

beforeEach(() => localStorage.clear());

it('re-pairing clears the old scope: view cache, scoped drafts and outbox, and every old snapshot-cache key; the new scope is kept', async () => {
  const invoke = createMemoryViewCacheInvoke();
  const oldScope = companionScope('old', 'paired-mac'), newScope = companionScope('new', 'paired-mac');
  await createViewCache(invoke, oldScope).put('list', { projects: [] });
  await createViewCache(invoke, newScope).put('list', { projects: [] });
  localStorage.setItem('freddai.companion.outboxScope', 'new');
  for (const k of ['freddai.companion.drafts.old', 'freddai.companion.outbox.v1.old', 'freddai.companion.snapshotCache.old', 'freddai.companion.snapshotCache', 'freddai.companion.drafts.orphan', 'freddai.companion.drafts.new']) localStorage.setItem(k, '{}');
  await clearLocalCompanionData({ scope: 'old', invoke, keepViewScope: newScope });
  expect([...invoke.state.scopes.keys()]).toEqual([newScope]);
  expect(Object.keys(localStorage).sort()).toEqual(['freddai.companion.drafts.new', 'freddai.companion.outboxScope']);
});

it('clearing everything (unpair) wipes every view cache and makes caches created earlier refuse writes', async () => {
  const invoke = createMemoryViewCacheInvoke();
  const before = createViewCache(invoke, companionScope('x', 'paired-mac'));
  await before.put('list', 1);
  await clearLocalCompanionData({ scope: 'x', invoke });
  expect(invoke.state.scopes.size).toBe(0);
  await before.put('list', 2);
  expect(invoke.state.scopes.size).toBe(0);
  await clearAllViewCaches(invoke);
});
