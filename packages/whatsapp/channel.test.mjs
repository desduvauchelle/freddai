import test from 'node:test';
import assert from 'node:assert/strict';
import { route, formatReply, splitReply } from './channel.mjs';

const own = '15555550100:3@s.whatsapp.net';
const peer = '15555550101@s.whatsapp.net';
const check = (remoteJid, fromMe = false, allowed = []) =>
  route({ id: 'incoming', remoteJid, fromMe }, own, allowed, new Set());
test('only exact authorized direct identities route', () => {
  assert.equal(check(peer), null);
  assert.equal(check('15555550101@g.us', false, ['+15555550101']), null);
  assert.equal(check(peer, true, ['+15555550101']), null);
  assert.deepEqual(check(peer, false, ['+15555550101']), { chat: peer, conversation: 'whatsapp:+15555550101' });
});
test('self-chat accepts owner device but drops known bridge echoes', () => {
  assert.ok(check(own, true));
  assert.equal(route({ remoteJid: own, fromMe: true, id: 'reply' }, own, [], new Set(['reply'])), null);
});
test('format links, bold, italic and table rows', () => {
  assert.equal(formatReply('**Hi** *there* [site](https://example.com)\n| A | B |\n|---|---|\n| 1 | 2 |'),
    '*Hi* _there_ site (https://example.com)\nA — B\n1 — 2');
});
test('split on code point boundaries without losing text', () => {
  assert.deepEqual(splitReply('abc😀x', 4), ['abc', '😀x']);
});

test('format pipe tables without outside borders and preserve fenced code', () => {
  assert.equal(formatReply('a | b\n---|---\n1 | 2\n\n```js\n2 ** 3\n```'), 'a — b\n1 — 2\n\n```\n2 ** 3\n```');
});
