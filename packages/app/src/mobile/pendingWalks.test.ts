import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createWalkQueue, keepList, readWalks, type WalkQueueDeps } from './pendingWalks';
import type { ShowAndTellVideo } from './showAndTell';

const video = (name = 'a'): ShowAndTellVideo => ({ path: `/app/freddai-showandtell/${name}.mp4`, name: `${name}.mp4`, mime: 'video/mp4', bytes: 1000, durationS: 10 });
const opts = { project: 'p1', permission_mode: 'ask' as const, split: 'single' as const };
const memory = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } }; };

let clock = 1_000_000;
let storage = memory();
let logs: { event: string; fields: Record<string, unknown> }[];
const client = {
  showAndTellSend: vi.fn(), showAndTellUploadStatus: vi.fn(), showAndTellDelete: vi.fn(async () => {}), showAndTellCleanup: vi.fn(async () => 0),
};
const make = (over: Partial<WalkQueueDeps> = {}) => createWalkQueue({ storage, key: () => 'walks', client: () => client as never, log: (event, fields) => logs.push({ event, fields }), now: () => clock, ...over });
const events = () => logs.map(l => l.event);
const settled = () => vi.waitFor(() => { /* wait until nothing is uploading */ });

beforeEach(() => {
  vi.clearAllMocks(); clock = 1_000_000; storage = memory(); logs = [];
  client.showAndTellSend.mockReset(); client.showAndTellUploadStatus.mockReset();
});

describe('pending show and tells', () => {
  it('reads a queue saved under the pre-rename key, logs it, and writes it to the new key', () => {
    storage.setItem('old', JSON.stringify([{ id: 'w1', video: video(), device: 'iPad', opts, createdAt: 1, attempts: 0, state: 'queued', sent: 0 }]));
    const q = make({ key: () => 'new', legacyKey: () => 'old' });
    expect(q.getSnapshot().walks.map(w => w.id)).toEqual(['w1']);
    expect(events()).toContain('showandtell.queue_migrated');
    expect(JSON.parse(storage.getItem('new')!)[0].id).toBe('w1');
  });

  it('queues the walk on a transport error and persists it with the retry backoff', async () => {
    client.showAndTellSend.mockRejectedValue(new Error('Connection interrupted. Check the conversation before retrying.'));
    const q = make();
    q.enqueue(video(), 'iPhone', opts);
    await vi.waitFor(() => expect(q.getSnapshot().walks[0]?.state).toBe('queued'));
    const [walk] = q.getSnapshot().walks;
    expect(walk).toMatchObject({ attempts: 1, retryAt: clock + 2000, error: expect.stringContaining('Connection interrupted'), opts, device: 'iPhone', video: video() });
    const saved = JSON.parse(storage.getItem('walks')!);
    expect(saved[0]).toMatchObject({ id: walk.id, state: 'queued', video: video(), opts });
    expect(logs.find(l => l.event === 'showandtell.queued')?.fields).toMatchObject({ reason: 'transport', error: expect.stringContaining('Connection interrupted') });
    expect(client.showAndTellDelete).not.toHaveBeenCalled();
  });

  it('does not queue a non-transport error: it waits for the user and is not auto-retried', async () => {
    client.showAndTellSend.mockRejectedValue(new Error('Project not found'));
    const q = make();
    q.enqueue(video(), 'iPhone', opts);
    await vi.waitFor(() => expect(q.getSnapshot().walks[0]?.state).toBe('failed'));
    expect(q.getSnapshot().walks[0].error).toBe('Project not found');
    expect(events()).toContain('showandtell.failed');
    expect(events()).not.toContain('showandtell.queued');
    q.retryNow('online'); clock += 60_000; q.retryNow('foreground');
    await new Promise(r => setTimeout(r, 10));
    expect(client.showAndTellSend).toHaveBeenCalledTimes(1);
    expect(client.showAndTellDelete).not.toHaveBeenCalled();
  });

  it('restores persisted walks after a restart; a send the app died in becomes queued', () => {
    storage.setItem('walks', JSON.stringify([{ id: 'w1', video: video(), device: 'iPad', opts, uploadId: 'u'.repeat(64), createdAt: 1, attempts: 2, state: 'uploading', sent: 400, retryAt: 5 }]));
    const walks = readWalks(storage, 'walks');
    expect(walks).toHaveLength(1);
    expect(walks[0]).toMatchObject({ id: 'w1', state: 'queued', uploadId: 'u'.repeat(64), sent: 400, device: 'iPad', opts });
    expect(walks[0].retryAt).toBeUndefined();
    expect(make().getSnapshot().walks[0].video).toEqual(video());
    expect(readWalks({ getItem: () => 'not json' }, 'walks')).toEqual([]);
  });

  it('resumes from the offset the Mac reports', async () => {
    const uploadId = 'a'.repeat(64);
    storage.setItem('walks', JSON.stringify([{ id: 'w1', video: video(), device: 'iPhone', opts, uploadId, createdAt: 1, attempts: 1, state: 'queued', sent: 0 }]));
    client.showAndTellUploadStatus.mockResolvedValue({ known: true, received: 300, finished: false });
    client.showAndTellSend.mockResolvedValue({ id: 'walk-9', uploadId });
    const q = make();
    q.start();
    await vi.waitFor(() => expect(q.getSnapshot().delivered).toHaveLength(1));
    expect(client.showAndTellUploadStatus).toHaveBeenCalledWith(uploadId);
    expect(client.showAndTellSend).toHaveBeenCalledWith(video(), 'iPhone', opts, expect.any(Function), { uploadId, offset: 300 });
    expect(logs.find(l => l.event === 'showandtell.resumed')?.fields).toMatchObject({ offset: 300, uploadId });
    expect(logs.find(l => l.event === 'showandtell.retry_attempt')?.fields).toMatchObject({ attempt: 2, resumeOffset: 300 });
    expect(events()).not.toContain('showandtell.restarted');
  });

  it('starts from zero and logs why when the Mac no longer knows the upload id', async () => {
    const uploadId = 'b'.repeat(64);
    storage.setItem('walks', JSON.stringify([{ id: 'w1', video: video(), device: 'iPhone', opts, uploadId, createdAt: 1, attempts: 1, state: 'queued', sent: 700 }]));
    client.showAndTellUploadStatus.mockResolvedValue({ known: false, received: 0 });
    client.showAndTellSend.mockResolvedValue({ id: 'walk-1', uploadId: 'c'.repeat(64) });
    const q = make();
    q.start();
    await vi.waitFor(() => expect(q.getSnapshot().delivered).toHaveLength(1));
    expect(client.showAndTellSend).toHaveBeenCalledWith(video(), 'iPhone', opts, expect.any(Function));
    expect(logs.find(l => l.event === 'showandtell.restarted')?.fields.reason).toMatch(/no longer knows/);
    expect(events()).not.toContain('showandtell.resumed');
  });

  it('restarts once when the Mac rejects a resumed upload mid-way', async () => {
    const uploadId = 'd'.repeat(64);
    storage.setItem('walks', JSON.stringify([{ id: 'w1', video: video(), device: 'iPhone', opts, uploadId, createdAt: 1, attempts: 1, state: 'queued', sent: 0 }]));
    client.showAndTellUploadStatus.mockResolvedValue({ known: true, received: 100 });
    client.showAndTellSend.mockRejectedValueOnce(new Error('Upload expired')).mockResolvedValueOnce({ id: 'walk-2' });
    const q = make();
    q.start();
    await vi.waitFor(() => expect(q.getSnapshot().delivered).toHaveLength(1));
    expect(client.showAndTellSend).toHaveBeenCalledTimes(2);
    expect(client.showAndTellSend.mock.calls[1]).toHaveLength(4);
    expect(logs.find(l => l.event === 'showandtell.restarted')?.fields.reason).toMatch(/Upload expired/);
  });

  it('removes the record and deletes the video once the Mac acknowledged finish', async () => {
    client.showAndTellSend.mockResolvedValue({ id: 'walk-7', uploadId: 'e'.repeat(64) });
    const q = make();
    q.enqueue(video(), 'iPhone', opts);
    await vi.waitFor(() => expect(q.getSnapshot().delivered).toHaveLength(1));
    expect(q.getSnapshot().walks).toEqual([]);
    expect(JSON.parse(storage.getItem('walks')!)).toEqual([]);
    expect(q.getSnapshot().delivered[0].walkId).toBe('walk-7');
    expect(client.showAndTellDelete).toHaveBeenCalledWith(video().path);
    expect(events()).toContain('showandtell.delivered');
  });

  it('discard removes the record and requests deletion of the file', async () => {
    client.showAndTellSend.mockRejectedValue(new Error('Mac did not respond'));
    const q = make();
    const id = q.enqueue(video(), 'iPhone', opts);
    await vi.waitFor(() => expect(q.getSnapshot().walks[0]?.state).toBe('queued'));
    await q.discard(id);
    expect(q.getSnapshot().walks).toEqual([]);
    expect(JSON.parse(storage.getItem('walks')!)).toEqual([]);
    expect(client.showAndTellDelete).toHaveBeenCalledWith(video().path);
    expect(events()).toContain('showandtell.discarded');
  });

  it('retries on the outbox schedule and on triggers, one upload at a time', async () => {
    let release: (v: { id: string }) => void = () => {};
    client.showAndTellSend.mockRejectedValueOnce(new Error('timed out')).mockRejectedValueOnce(new Error('timed out'));
    const q = make();
    q.enqueue(video('a'), 'iPhone', opts);
    await vi.waitFor(() => expect(q.getSnapshot().walks[0]?.attempts).toBe(1));
    await vi.waitFor(() => expect(q.getSnapshot().walks[0]?.state).toBe('queued'));
    q.enqueue(video('b'), 'iPhone', opts);
    await vi.waitFor(() => expect(client.showAndTellSend).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(q.getSnapshot().walks.every(w => w.state === 'queued')).toBe(true));
    expect(q.getSnapshot().walks.map(w => w.retryAt! - clock)).toEqual([2000, 2000]);
    client.showAndTellSend.mockImplementation(() => new Promise(r => { release = r; }));
    q.retryNow('online');
    await vi.waitFor(() => expect(client.showAndTellSend).toHaveBeenCalledTimes(3));
    q.retryNow('foreground');
    await new Promise(r => setTimeout(r, 10));
    expect(client.showAndTellSend).toHaveBeenCalledTimes(3);
    expect(q.getSnapshot().walks.filter(w => w.state === 'uploading')).toHaveLength(1);
    release({ id: 'w' });
    await vi.waitFor(() => expect(q.getSnapshot().delivered).toHaveLength(1));
    expect(events()).toContain('showandtell.retry_trigger');
    await settled();
  });

  it('never sweeps a video that is still pending', async () => {
    client.showAndTellSend.mockRejectedValue(new Error('timed out'));
    const q = make();
    q.enqueue(video('a'), 'iPhone', opts); q.enqueue(video('b'), 'iPhone', opts);
    await vi.waitFor(() => expect(q.getSnapshot().walks.every(w => w.state === 'queued')).toBe(true));
    expect(keepList(q.getSnapshot().walks)).toEqual([video('a').path, video('b').path]);
    await q.cleanup();
    expect(client.showAndTellCleanup).toHaveBeenCalledWith([video('a').path, video('b').path]);
  });

  it('queues without calling the Mac while disconnected', async () => {
    const q = make();
    q.setConnected(false);
    q.enqueue(video(), 'iPhone', opts);
    await vi.waitFor(() => expect(q.getSnapshot().walks[0]?.state).toBe('queued'));
    expect(client.showAndTellSend).not.toHaveBeenCalled();
    expect(logs.find(l => l.event === 'showandtell.queued')?.fields.reason).toBe('offline');
  });
});
