import { describe, expect, it } from 'vitest';
import type { CompanionClient } from '../companion';
import { setBucketInbox, StaleBucketError, STALE_BUCKET_MESSAGE, createBucketEdit, deleteBucketEdit, saveBucketEdit, saveScoutSettings, blankBucket, bucketProblems, INBOX_REQUIRED } from './buckets-edit';
import { parseBucketsFile } from '../../desktop/scout/store';
import type { Bucket, Source } from '../../desktop/scout/types';

/** A host with one scout-buckets.json text; every write is recorded. */
function host(initial: string | null) {
  let text = initial;
  const writes: string[] = [];
  const client = { scout: async (op: string, input?: { name?: string; content?: string }) => {
    if (op === 'scout_file_read') return text == null ? { exists: false, content: null } : { exists: true, content: text };
    if (op === 'scout_file_write') { text = input!.content!; writes.push(text); return { bytes: text.length }; }
    if (op === 'scout_auto_delete_bucket') return { removed_activation: true, closed_proposals: 0 };
    throw new Error(`unexpected ${op}`);
  } } as unknown as CompanionClient;
  return { client, writes, get text() { return text!; }, set text(v: string) { text = v; } };
}

// Fields the phone does not know or edit: examples, catches, stopIf, a future field, an unknown top-level key and an unknown setting.
const bucket = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: id, code: 'BK', workspaceId: null, enabled: true, priority: 3, trigger: 'new_message', sourceIds: ['src-a'],
  conditions: { match: 'all', rules: [] }, steps: [{ id: 's1', kind: 'archive', label: 'Archive', futureStepField: { keep: true } }],
  stopIf: [{ id: 'x', field: 'from', op: 'is', value: 'boss@x.example' }], followThrough: false, createdAt: 1, updatedAt: 2,
  examples: { positive: [{ itemId: 'i1', subject: 'Hi' }], negative: [] }, catches: { summary: 'Things', rules: ['a'] }, futureField: { a: [1, 2, 3] }, ...over,
});
const fileOf = (buckets: unknown[]) => ({ version: 2, futureTop: 'keep me', buckets, rulesLearned: [], settings: { classifierModel: 'm/1', futureSetting: 7 } });
const pretty = (v: unknown) => JSON.stringify(v, null, 2);

describe('saving a bucket from the phone', () => {
  it('changes only the edited field and updatedAt: the rest of the file is byte-for-byte what the Mac wrote', async () => {
    const original = fileOf([bucket('b1'), bucket('b2', { sourceIds: [] })]);
    const h = host(pretty(original));
    const base = parseBucketsFile(h.text).buckets[0]!;
    await saveBucketEdit(h.client, base, { ...base, name: 'Renamed' }, 99);
    const expected = fileOf([bucket('b1', { name: 'Renamed', updatedAt: 99 }), bucket('b2', { sourceIds: [] })]);
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0]).toBe(pretty(expected));
  });
  it('keeps sourceIds, examples, conditions, catches, stopIf and priority when another field is edited', async () => {
    const h = host(pretty(fileOf([bucket('b1')])));
    const base = parseBucketsFile(h.text).buckets[0]!;
    await saveBucketEdit(h.client, base, { ...base, enabled: false }, 5);
    const saved = JSON.parse(h.text).buckets[0] as Record<string, unknown>;
    for (const k of ['sourceIds', 'examples', 'conditions', 'catches', 'stopIf', 'priority', 'futureField', 'steps']) expect(saved[k]).toEqual((bucket('b1') as Record<string, unknown>)[k]);
    expect(saved.enabled).toBe(false);
    expect(JSON.parse(h.text).futureTop).toBe('keep me');
    expect(JSON.parse(h.text).settings).toEqual({ classifierModel: 'm/1', futureSetting: 7 });
  });
  it('saves a changed inbox selection and nothing else', async () => {
    const h = host(pretty(fileOf([bucket('b1')])));
    const base = parseBucketsFile(h.text).buckets[0]!;
    await saveBucketEdit(h.client, base, { ...base, sourceIds: ['src-b'] }, 8);
    expect(JSON.parse(h.text).buckets[0]).toEqual({ ...bucket('b1'), sourceIds: ['src-b'], updatedAt: 8 });
  });
  it('writes nothing and says the bucket changed when the Mac edited it (updatedAt or content) after the editor opened', async () => {
    const h = host(pretty(fileOf([bucket('b1')])));
    const base = parseBucketsFile(h.text).buckets[0]!;
    h.text = pretty(fileOf([bucket('b1', { updatedAt: 50, catches: { summary: 'Edited on the Mac', rules: [] } })]));
    await expect(saveBucketEdit(h.client, base, { ...base, name: 'Phone edit' })).rejects.toThrow(new StaleBucketError(STALE_BUCKET_MESSAGE).message);
    expect(h.writes).toHaveLength(0);
    expect(STALE_BUCKET_MESSAGE).toBe('This bucket was changed on your Mac. Reload to see it.');
  });
  it('applies the edit to the file as it is NOW, so another bucket the Mac changed meanwhile is kept', async () => {
    const h = host(pretty(fileOf([bucket('b1'), bucket('b2')])));
    const base = parseBucketsFile(h.text).buckets[0]!;
    h.text = pretty(fileOf([bucket('b1'), bucket('b2', { name: 'Edited on the Mac', updatedAt: 70 })]));
    await saveBucketEdit(h.client, base, { ...base, name: 'Phone edit' }, 80);
    const saved = JSON.parse(h.text);
    expect(saved.buckets.map((b: Bucket) => b.name)).toEqual(['Phone edit', 'Edited on the Mac']);
  });
  it('refuses when the bucket was deleted on the Mac', async () => {
    const h = host(pretty(fileOf([bucket('b1')])));
    const base = parseBucketsFile(h.text).buckets[0]!;
    h.text = pretty(fileOf([]));
    await expect(saveBucketEdit(h.client, base, { ...base, name: 'x' })).rejects.toBeInstanceOf(StaleBucketError);
    expect(h.writes).toHaveLength(0);
  });
  it('a new bucket is appended with its inboxes and the rest of the file untouched', async () => {
    const h = host(pretty(fileOf([bucket('b1')])));
    const blank = blankBucket([{ id: 'src-a', kind: 'gmail', account: 'a@x.example', label: 'A', syncState: 'live', paused: false } as Source], parseBucketsFile(h.text), 'src-a', 10);
    await createBucketEdit(h.client, { ...blank, name: 'New' }, 10);
    const saved = JSON.parse(h.text);
    expect(saved.buckets[0]).toEqual(bucket('b1'));
    expect(saved.buckets[1]).toMatchObject({ name: 'New', sourceIds: ['src-a'], priority: 4 });
    expect(saved.futureTop).toBe('keep me');
  });
  it('deleting and changing settings also keep unknown fields', async () => {
    const h = host(pretty(fileOf([bucket('b1'), bucket('b2')])));
    await deleteBucketEdit(h.client, 'b1');
    expect(JSON.parse(h.text).buckets).toEqual([bucket('b2')]);
    await saveScoutSettings(h.client, { classifierModel: 'm/2' });
    expect(JSON.parse(h.text).settings).toEqual({ classifierModel: 'm/2', futureSetting: 7 });
    expect(JSON.parse(h.text).futureTop).toBe('keep me');
  });
  it('one inbox only: setBucketInbox replaces, and a bucket with two inboxes is refused with no write', async () => {
    const h = host(pretty(fileOf([bucket('b1')])));
    const base = parseBucketsFile(h.text).buckets[0]!;
    expect(setBucketInbox({ ...base, sourceIds: ['src-a'] }, 'src-b').sourceIds).toEqual(['src-b']);
    const two = { ...base, sourceIds: ['src-a', 'src-b'] };
    await expect(saveBucketEdit(h.client, base, two)).rejects.toThrow('a bucket belongs to exactly one inbox (got 2)'.replace('a bucket', 'A bucket'));
    await expect(createBucketEdit(h.client, { ...two, id: 'n' })).rejects.toThrow(/exactly one inbox \(got 2\)/);
    expect(h.writes).toHaveLength(0);
  });
  it('a new bucket needs an inbox', () => {
    const b = { ...bucket('n'), sourceIds: [] } as unknown as Bucket;
    expect(bucketProblems(b, 0, true)).toContain(INBOX_REQUIRED);
    expect(bucketProblems(b, 0, false)).not.toContain(INBOX_REQUIRED);
  });
});
