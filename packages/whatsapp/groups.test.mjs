import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { extractText, isGroupJid, isWatched, timestampMs, parseLines, pruneRecords, createRecorder, RETENTION_MS, PRUNE_EVERY_MS } from './groups.mjs';

test('extracts text and captions only', () => {
  assert.equal(extractText({ conversation: 'hi' }), 'hi');
  assert.equal(extractText({ extendedTextMessage: { text: 'link https://a.b' } }), 'link https://a.b');
  assert.equal(extractText({ imageMessage: { caption: 'cap' } }), 'cap');
  assert.equal(extractText({ videoMessage: { caption: 'vid' } }), 'vid');
  assert.equal(extractText({ audioMessage: {} }), null);
  assert.equal(extractText({ conversation: '  ' }), null);
  assert.equal(extractText(undefined), null);
});
test('group jid exact, watch names match like WhatsApp shows them', () => {
  assert.ok(isGroupJid('12036302@g.us'));
  assert.ok(!isGroupJid('../x@g.us'));
  assert.ok(!isGroupJid('1555@s.whatsapp.net'));
  assert.ok(isWatched('X Boost', ['Boost LinkedIn', 'X Boost']));
  assert.ok(isWatched('X boost', ['X Boost']));
  assert.ok(isWatched('\u200eBoost Linkedin ', ['Boost LinkedIn']));
  assert.ok(!isWatched('X Boost 2', ['X Boost']));
  assert.ok(!isWatched('X Boost', []));
});
test('timestamps are seconds converted to ms, Long-like supported', () => {
  assert.equal(timestampMs(1700000000), 1700000000000);
  assert.equal(timestampMs({ toString: () => '1700000000' }), 1700000000000);
  assert.equal(timestampMs(undefined, 5), 5);
});
test('parseLines drops torn lines and prune keeps the last 7 days', () => {
  const now = 10 * RETENTION_MS;
  const records = parseLines(`{"id":"a","ts":${now - RETENTION_MS - 1}}\n{"id":"b","ts":${now}}\n{"id":"c","ts"`);
  assert.deepEqual(records.map(r => r.id), ['a', 'b']);
  assert.deepEqual(pruneRecords(records, now).map(r => r.id), ['b']);
});
test('recorder appends, dedups, prunes at most hourly, writes 0600', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wa-groups-'));
  let clock = 100 * RETENTION_MS;
  const recorder = createRecorder(dir, () => clock);
  const jid = '1203@g.us';
  const file = path.join(dir, 'groups', `${jid}.jsonl`);
  const old = { id: 'old', ts: clock - RETENTION_MS - 1000, sender: 's', text: 'old' };
  const fresh = { id: 'new', ts: clock - 1000, sender: 's', text: 'new' };
  assert.equal(await recorder.record(jid, fresh), true);
  assert.equal(await recorder.record(jid, fresh), false);
  clock += 60_000; // within the hour: old record is not pruned
  assert.equal(await recorder.record(jid, old), true);
  assert.equal(parseLines(await readFile(file, 'utf8')).length, 2);
  clock += PRUNE_EVERY_MS;
  assert.equal(await recorder.record(jid, { id: 'x', ts: clock, sender: 's', text: 'x' }), true);
  assert.deepEqual(parseLines(await readFile(file, 'utf8')).map(r => r.id), ['new', 'x']);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  // A new process dedups against what is on disk.
  assert.equal(await createRecorder(dir, () => clock).record(jid, fresh), false);
});
