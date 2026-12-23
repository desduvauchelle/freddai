import { describe, expect, it } from 'vitest';
import { createFixtureClient } from './fixture-client';

describe('fixture thread rename', () => {
  it('renames a thread with the trimmed title and refuses an empty one loudly', async () => {
    const client = createFixtureClient();
    const first = (await client.snapshot(new AbortController().signal)).threads[0];
    await client.action!({ thread: first.id, action: 'rename', title: '  Fresh name  ' });
    const after = (await client.snapshot(new AbortController().signal)).threads.find(t => t.id === first.id);
    expect(after?.title).toBe('Fresh name');
    await expect(client.action!({ thread: first.id, action: 'rename', title: '   ' })).rejects.toThrow(/cannot be empty/);
  });
});
