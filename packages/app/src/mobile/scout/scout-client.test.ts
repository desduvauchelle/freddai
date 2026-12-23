import { describe, expect, it } from 'vitest';
import { createFixtureClient } from '../fixture-client';
import type { CompanionClient } from '../companion';
import * as scout from './scout-client';
import { scoutAvailable, type ScoutOperation } from './types';

const fixture = () => createFixtureClient();

describe('scout-client against the fixture client', () => {
  it('is available only when the host advertises it', async () => {
    const client = fixture();
    const snapshot = await client.snapshot(new AbortController().signal);
    expect(scoutAvailable(client, snapshot)).toBe(true);
    expect(scoutAvailable(client, { ...snapshot, hostCapabilities: { schedule_model_sequence: true } })).toBe(false);
    expect(scoutAvailable({ ...client, scout: undefined }, snapshot)).toBe(false);
  });

  it('loads state, buckets in four modes, and parses the inbox files', async () => {
    const client = fixture();
    const { buckets } = await scout.loadAutoState(client);
    expect(buckets.map(b => [b.mode, b.paused])).toEqual([['training', false], ['automatic', false], ['automatic', true], ['draft', false], ['draft', false]]);
    const inbox = await scout.readInbox(client);
    expect(inbox?.items).toHaveLength(11);
    expect(new Set(inbox?.items.map(i => i.lane))).toEqual(new Set(['focus', 'backlog']));
    expect((await scout.readBuckets(client)).buckets).toHaveLength(5);
    const sources = await scout.loadSources(client);
    expect(sources.find(s => s.id === 'src-work')?.projectId).toBe('lucy-web');
    expect(sources.find(s => s.id === 'src-personal')?.workspaceId).toBeUndefined();
    expect(sources.find(s => s.id === 'src-old')?.paused).toBe(true);
  });

  it('approving a proposal takes it out of the pending list and into executed', async () => {
    const client = fixture();
    const pending = await scout.listProposals(client, { state: 'pending' });
    expect(pending).toHaveLength(4);
    await scout.respondProposal(client, pending[0]!.id, 'approve');
    expect((await scout.listProposals(client, { state: 'pending' })).map(p => p.id)).not.toContain(pending[0]!.id);
    expect((await scout.listProposals(client, { state: 'executed' })).map(p => p.id)).toContain(pending[0]!.id);
    expect((await scout.readInbox(client))?.items.find(i => i.id === pending[0]!.item_id)?.status).toBe('handled');
  });

  it('approving the proposal that sends mail works like any other approve and carries the outgoing message', async () => {
    const client = fixture();
    const send = (await scout.listProposals(client, { state: 'pending' })).find(p => p.id === 'p-6')!;
    expect(send.actions.find(a => a.kind === 'send')?.args).toMatchObject({ to: ['dana@northfield.example'], subject: 'Re: Demo agenda for Thursday?' });
    await scout.respondProposal(client, 'p-6', 'approve');
    expect((await scout.listProposals(client, { state: 'executed' })).map(p => p.id)).toContain('p-6');
  });

  it('rejects, undoes and ignores through the same state', async () => {
    const client = fixture();
    await scout.respondProposal(client, 'p-2', 'reject');
    expect((await scout.listProposals(client, { state: 'rejected' })).map(p => p.id)).toEqual(['p-2']);
    const executed = (await scout.listProposals(client, { state: 'executed' }))[0]!;
    expect(executed.undoable).toBe(true);
    await scout.undoProposal(client, executed.id);
    expect((await scout.listProposals(client, { state: 'undone' })).map(p => p.id)).toEqual([executed.id]);
    expect((await scout.listProposals(client, { state: 'failed' }))).toHaveLength(1);
  });

  it('changes bucket mode, pause and deletion', async () => {
    const client = fixture();
    const cold = (await scout.loadAutoState(client)).buckets.find(b => b.bucket_id === 'b-cold')!;
    await scout.setBucketMode(client, { bucket_id: 'b-cold', mode: 'training', revision: cold.current_revision });
    await scout.pauseBucket(client, 'b-bills', true);
    const after = (await scout.loadAutoState(client)).buckets;
    expect(after.find(b => b.bucket_id === 'b-cold')?.mode).toBe('training');
    expect(after.find(b => b.bucket_id === 'b-bills')?.paused).toBe(true);
    await scout.deleteBucket(client, 'b-cold');
    expect((await scout.loadAutoState(client)).buckets.map(b => b.bucket_id)).not.toContain('b-cold');
  });

  it('saves source preferences and settings into the in-memory files', async () => {
    const client = fixture();
    const updated = await scout.updateSourcePref(client, 'src-personal', { workspaceId: 'ws-home', nickname: 'Home mail', paused: true });
    expect(updated.find(s => s.id === 'src-personal')).toMatchObject({ workspaceId: 'ws-home', nickname: 'Home mail', paused: true });
    expect((await scout.loadSources(client)).find(s => s.id === 'src-personal')).toMatchObject({ workspaceId: 'ws-home', paused: true });
    const buckets = await scout.readBuckets(client);
    await scout.writeBuckets(client, { ...buckets, settings: { ...buckets.settings, classifierModel: 'other/model' } });
    expect((await scout.readBuckets(client)).settings?.classifierModel).toBe('other/model');
  });

  it('lists the feed and notes, and marks a note read', async () => {
    const client = fixture();
    expect((await scout.listFeed(client)).entries).toHaveLength(5);
    const page = await scout.listFeed(client, { limit: 2 });
    expect(page.entries).toHaveLength(2);
    expect(page.nextBefore).toBeTruthy();
    const notes = await scout.listNotes(client);
    expect(notes).toHaveLength(2);
    const unread = notes.find(n => n.updatedAt > (n.readAt ?? 0))!;
    expect(unread).toBeTruthy();
    await scout.markNoteRead(client, unread.id);
    expect((await scout.getNote(client, unread.id)).readAt).toBeGreaterThanOrEqual(unread.updatedAt);
    expect(await scout.syncNow(client)).toMatchObject({ matched: 0 });
  });

  it('passes the Mac error text through and refuses without a Scout-capable client', async () => {
    const failing = { scout: async () => { throw new Error('Update Freddai on your Mac to use Scout'); } } as unknown as CompanionClient;
    await expect(scout.loadAutoState(failing)).rejects.toThrow('Update Freddai on your Mac to use Scout');
    await expect(scout.loadAutoState({} as CompanionClient)).rejects.toThrow('cannot reach Scout');
  });

  it('marks only selected feed posts and counts each once', async () => {
    const client = fixture();
    expect(await scout.markFeedRead(client, ['f-1'])).toEqual({ marked: 1 });
    expect(await scout.markFeedRead(client, ['f-1'])).toEqual({ marked: 0 });
    expect((await scout.listFeed(client)).entries.filter(e => e.read).map(e => e.id)).toEqual(['f-1']);
  });

  it('the ScoutOperation union is exactly the Rust allowlist', async () => {
    const rust = (await import('node:fs')).readFileSync(`${process.cwd()}/../../apps/native/src-tauri/src/companion_operations.rs`, 'utf8');
    const block = /SCOUT_PHONE_OPERATIONS: &\[&str\] = &\[([\s\S]*?)\];/.exec(rust)![1]!;
    const names = [...block.matchAll(/"([a-z_]+)"/g)].map(m => m[1]!).sort();
    const ts = (await import('node:fs')).readFileSync(`${process.cwd()}/src/mobile/scout/types.ts`, 'utf8');
    const union = /export type ScoutOperation =([\s\S]*?);/.exec(ts)![1]!;
    const tsNames = [...union.matchAll(/'([a-z_]+)'/g)].map(m => m[1]!).sort();
    expect(tsNames).toEqual(names);
    const typed: ScoutOperation[] = tsNames as ScoutOperation[];
    expect(typed).toHaveLength(28);
  });
});
