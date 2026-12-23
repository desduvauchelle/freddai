import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { createRelay, apnsJwt, apnsConfigFromEnv } from './server.mjs';
test('mailboxes authenticate, isolate devices, preserve retries and only carry ciphertext', async () => {
  const server = createRelay(); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const token = randomBytes(32).toString('hex'), mailbox = createHash('sha256').update(token).digest('hex');
  const base = `http://127.0.0.1:${server.address().port}/v1/mailboxes/${mailbox}`;
  const call = (path, method = 'GET', body, auth = token) => fetch(base + path, { method, headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const id = randomBytes(32).toString('hex'), envelope = { nonce: randomBytes(12).toString('hex'), ciphertext: randomBytes(32).toString('hex') };
  try {
    assert.equal((await call('/requests', 'GET', undefined, randomBytes(32).toString('hex'))).status, 401);
    assert.equal((await call(`/requests/${id}`, 'POST', { id, prompt: 'plaintext' })).status, 400);
    assert.equal((await call(`/requests/${id}`, 'POST', { id, envelope, extra: 'discard' })).status, 200);
    assert.deepEqual(await (await call('/requests')).json(), [{ id, envelope }]);
    assert.equal((await call(`/responses/${id}`)).status, 202);
    assert.equal((await call(`/responses/${id}`, 'POST', { id, envelope })).status, 200);
    assert.deepEqual(await (await call('/requests')).json(), []);
    assert.equal((await call(`/requests/${id}`, 'POST', { id, envelope })).status, 200);
    assert.deepEqual(await (await call('/requests')).json(), []);
    assert.deepEqual(await (await call(`/responses/${id}`)).json(), { id, envelope });
    assert.equal((await call(`/responses/${randomBytes(32).toString('hex')}`, 'POST', { id, envelope })).status, 404);
  } finally { await new Promise(r => server.close(r)); }
});

test('sequential attachment and dictation chunks do not exhaust a mailbox with completed replies', async () => {
  const server = createRelay(); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const token = randomBytes(32).toString('hex'), mailbox = createHash('sha256').update(token).digest('hex');
  const base = `http://127.0.0.1:${server.address().port}/v1/mailboxes/${mailbox}`;
  const call = (path, method = 'GET', body) => fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  try {
    // Native uploads await begin, every 24 KiB chunk, then finish/transcribe.
    // A 1 MiB recording already needs more than 32 request/response pairs.
    for (let chunk = 0; chunk < 46; chunk++) {
      const id = randomBytes(32).toString('hex');
      const request = { id, envelope: { nonce: randomBytes(12).toString('hex'), ciphertext: randomBytes(48 * 1024).toString('hex') } };
      const response = { id, envelope: { nonce: randomBytes(12).toString('hex'), ciphertext: randomBytes(32).toString('hex') } };
      assert.equal((await call(`/requests/${id}`, 'POST', request)).status, 200, `upload step ${chunk} must be accepted`);
      assert.equal((await call(`/responses/${id}`, 'POST', response)).status, 200);
      assert.deepEqual(await (await call(`/responses/${id}`)).json(), response);
      // Preserve an acknowledged response for retries without replaying its mutation.
      assert.equal((await call(`/requests/${id}`, 'POST', request)).status, 200);
      assert.deepEqual(await (await call('/requests')).json(), []);
    }
  } finally { await new Promise(r => server.close(r)); }
});

test('mailbox still rejects more than 32 pending requests', async () => {
  const server = createRelay(); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const token = randomBytes(32).toString('hex'), mailbox = createHash('sha256').update(token).digest('hex');
  const base = `http://127.0.0.1:${server.address().port}/v1/mailboxes/${mailbox}`;
  try {
    for (let pending = 0; pending < 33; pending++) {
      const id = randomBytes(32).toString('hex');
      const response = await fetch(`${base}/requests/${id}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ id, envelope: { nonce: randomBytes(12).toString('hex'), ciphertext: randomBytes(32).toString('hex') } }) });
      assert.equal(response.status, pending < 32 ? 200 : 503);
    }
  } finally { await new Promise(r => server.close(r)); }
});

// ---- Preview tunnel ----
import { WebSocket } from 'ws';
const hexId = () => randomBytes(32).toString('hex');
async function tunnelEnv(options) {
  const server = createRelay(options); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const token = hexId(), mailbox = createHash('sha256').update(token).digest('hex'), port = server.address().port;
  const dial = (role, session, auth = token, box = mailbox) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/tunnels/${box}/${session}?role=${role}`, { headers: { Authorization: `Bearer ${auth}` } });
    ws.closed = new Promise(r => ws.on('close', code => r(code))); ws.on('error', () => {});
    ws.opened = new Promise((res, rej) => { ws.on('open', res); ws.on('unexpected-response', (_q, r) => rej(Object.assign(new Error('http'), { status: r.statusCode }))); ws.on('error', rej); });
    return ws;
  };
  const stop = async () => { await new Promise(r => server.close(r)); };
  return { server, token, mailbox, dial, stop };
}
const once = (ws, ev) => new Promise(r => ws.once(ev, (...a) => r(a)));

test('tunnel pairs mac and device and forwards binary verbatim both ways', async () => {
  const env = await tunnelEnv(); const session = hexId();
  try {
    const mac = env.dial('mac', session), device = env.dial('device', session);
    await Promise.all([mac.opened, device.opened]);
    const a = randomBytes(5000), b = Buffer.from([0, 1, 2, 255]);
    const gotMac = once(mac, 'message'); device.send(a);
    const [m, isBin] = await gotMac; assert.ok(isBin); assert.deepEqual(m, a);
    const gotDev = once(device, 'message'); mac.send(b);
    assert.deepEqual((await gotDev)[0], b);
    mac.close(1000); assert.equal(await device.closed, 1000);
  } finally { await env.stop(); }
});

test('tunnel rejects bad token with HTTP 401 before upgrading', async () => {
  const env = await tunnelEnv();
  try {
    const bad = env.dial('mac', hexId(), hexId());
    await assert.rejects(bad.opened, e => e.status === 401);
    const malformed = env.dial('mac', hexId(), 'nope');
    await assert.rejects(malformed.opened, e => e.status === 401);
  } finally { await env.stop(); }
});

test('tunnel closes lone socket with 4408 when peer never arrives', async () => {
  const env = await tunnelEnv({ pairTimeoutMs: 100 });
  try { const mac = env.dial('mac', hexId()); assert.equal(await mac.closed, 4408); } finally { await env.stop(); }
});

test('tunnel closes a duplicate role with 4409 and keeps the original', async () => {
  const env = await tunnelEnv(); const session = hexId();
  try {
    const mac = env.dial('mac', session); await mac.opened;
    const dup = env.dial('mac', session); assert.equal(await dup.closed, 4409);
    const device = env.dial('device', session); await device.opened;
    const got = once(device, 'message'); mac.send(Buffer.from('x')); assert.deepEqual((await got)[0], Buffer.from('x'));
    mac.close(1000); await device.closed;
  } finally { await env.stop(); }
});

test('tunnel rejects text with 4400 and oversize with 4413, closing the peer', async () => {
  const env = await tunnelEnv({ maxMessage: 1024 });
  try {
    let s = hexId(); let mac = env.dial('mac', s), device = env.dial('device', s); await Promise.all([mac.opened, device.opened]);
    mac.send('hello'); assert.equal(await mac.closed, 4400); await device.closed;
    s = hexId(); mac = env.dial('mac', s); device = env.dial('device', s); await Promise.all([mac.opened, device.opened]);
    mac.send(randomBytes(1025)); assert.equal(await mac.closed, 4413); await device.closed;
    s = hexId(); mac = env.dial('mac', s); device = env.dial('device', s); await Promise.all([mac.opened, device.opened]);
    mac.send(randomBytes(1024)); assert.deepEqual((await once(device, 'message'))[0].length, 1024);
    mac.close(); await device.closed;
  } finally { await env.stop(); }
});

test('tunnel propagates close code to the peer and idles out', async () => {
  const env = await tunnelEnv({ idleTimeoutMs: 150 });
  try {
    let s = hexId(); let mac = env.dial('mac', s), device = env.dial('device', s); await Promise.all([mac.opened, device.opened]);
    device.close(4001); assert.equal(await mac.closed, 4001);
    s = hexId(); mac = env.dial('mac', s); device = env.dial('device', s); await Promise.all([mac.opened, device.opened]);
    assert.equal(await mac.closed, 1001); await device.closed;
  } finally { await env.stop(); }
});

test('tunnel caps concurrent sessions per mailbox and frees slots on close', async () => {
  const env = await tunnelEnv({ maxSessionsPerMailbox: 2 });
  try {
    const a = env.dial('mac', hexId()), b = env.dial('mac', hexId()); await Promise.all([a.opened, b.opened]);
    await assert.rejects(env.dial('mac', hexId()).opened, e => e.status === 429);
    a.close(1000); await a.closed; await new Promise(r => setTimeout(r, 50));
    const c = env.dial('mac', hexId()); await c.opened; b.close(); c.close(); await Promise.all([b.closed, c.closed]);
  } finally { await env.stop(); }
});

test('tunnel caps pending sessions globally', async () => {
  const env = await tunnelEnv({ maxPending: 1 });
  try {
    const a = env.dial('mac', hexId()); await a.opened;
    await assert.rejects(env.dial('mac', hexId()).opened, e => e.status === 503);
    a.close(); await a.closed;
  } finally { await env.stop(); }
});

test('private admission rejects self-created mailboxes and never grants access from a mailbox token', async () => {
  const adminToken = hexId(), env = await tunnelEnv({ adminToken });
  const origin = `http://127.0.0.1:${env.server.address().port}`;
  const headers = { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' };
  const admit = (token, mailboxes) => fetch(`${origin}/v1/admission`, { method: 'POST', headers: { ...headers, Authorization: `Bearer ${token}` }, body: JSON.stringify({ mailboxes }) });
  const get = () => fetch(`${origin}/v1/mailboxes/${env.mailbox}/requests`, { headers });
  try {
    assert.equal((await get()).status, 403);
    await assert.rejects(env.dial('mac', hexId()).opened, e => e.status === 403);
    assert.equal((await admit(env.token, [env.mailbox])).status, 401);
    assert.equal((await admit(adminToken, ['invalid'])).status, 400);
    assert.equal((await admit(adminToken, Array.from({ length: 17 }, hexId))).status, 400);
    assert.equal((await get()).status, 403);
    assert.equal((await admit(adminToken, [env.mailbox])).status, 200);
    assert.equal((await get()).status, 200);
    const s = hexId(), mac = env.dial('mac', s), phone = env.dial('device', s);
    await Promise.all([mac.opened, phone.opened]);
    const got = once(phone, 'message'); mac.send(Buffer.from('opaque preview')); assert.equal((await got)[0].toString(), 'opaque preview');
    // A second independent synthetic registration cannot erase an existing device.
    assert.equal((await admit(adminToken, [hexId()])).status, 200);
    assert.equal((await get()).status, 200);
    mac.close(); await phone.closed;
  } finally { await env.stop(); }
});

test('admission expires, closes expired tunnels and can be renewed without re-pairing', async () => {
  const adminToken = hexId(), env = await tunnelEnv({ adminToken, admissionTtlMs: 120 });
  const origin = `http://127.0.0.1:${env.server.address().port}`;
  const renew = () => fetch(`${origin}/v1/admission`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ mailboxes: [env.mailbox] }) });
  const get = () => fetch(`${origin}/v1/mailboxes/${env.mailbox}/requests`, { headers: { Authorization: `Bearer ${env.token}` } });
  try {
    await renew(); const ws = env.dial('mac', hexId()); await ws.opened;
    await new Promise(r => setTimeout(r, 150));
    assert.equal((await get()).status, 403); assert.equal(await ws.closed, 4403);
    await renew(); assert.equal((await get()).status, 200);
  } finally { await env.stop(); }
});

test('paired tunnels count toward the global limit and closing frees capacity', async () => {
  const env = await tunnelEnv({ maxSessions: 1 });
  try {
    const s = hexId(), mac = env.dial('mac', s), phone = env.dial('device', s);
    await Promise.all([mac.opened, phone.opened]);
    await assert.rejects(env.dial('mac', hexId()).opened, e => e.status === 503);
    mac.close(); await phone.closed;
    const next = env.dial('mac', hexId()); await next.opened; next.close(); await next.closed;
  } finally { await env.stop(); }
});

test('upgrade attempts are rate limited separately from normal requests', async () => {
  const env = await tunnelEnv({ upgradeLimit: 2 });
  try {
    await assert.rejects(env.dial('mac', hexId(), hexId()).opened, e => e.status === 401);
    await assert.rejects(env.dial('mac', hexId(), hexId()).opened, e => e.status === 401);
    await assert.rejects(env.dial('mac', hexId()).opened, e => e.status === 429);
    const response = await fetch(`http://127.0.0.1:${env.server.address().port}/v1/mailboxes/${env.mailbox}/requests`, { headers: { Authorization: `Bearer ${env.token}` } });
    assert.equal(response.status, 200);
  } finally { await env.stop(); }
});

test('waiting preview frames have a global byte cap that is released on closure', async () => {
  const env = await tunnelEnv({ maxQueuedBytes: 1024 });
  try {
    const a = env.dial('mac', hexId()), b = env.dial('mac', hexId());
    await Promise.all([a.opened, b.opened]);
    a.send(Buffer.alloc(800)); b.send(Buffer.alloc(800));
    assert.equal(await b.closed, 4413);
    a.close(); await a.closed;
    const s = hexId(), c = env.dial('mac', s); await c.opened; c.send(Buffer.alloc(800));
    const d = env.dial('device', s), got = once(d, 'message'); await d.opened;
    assert.equal((await got)[0].length, 800); c.close(); await d.closed;
  } finally { await env.stop(); }
});

test('invalid admission configuration fails closed', () => {
  for (const adminToken of ['', 'bad', 'A'.repeat(64)]) assert.throws(() => createRelay({ adminToken }), /Invalid relay admission/);
});

test('paired tunnel outgoing byte cap closes overload instead of buffering it', async () => {
  const env = await tunnelEnv({ maxBufferedBytes: 512 });
  try {
    const s = hexId(), mac = env.dial('mac', s), phone = env.dial('device', s);
    await Promise.all([mac.opened, phone.opened]);
    mac.send(Buffer.alloc(513)); assert.equal(await mac.closed, 4413); await phone.closed;
  } finally { await env.stop(); }
});

// ---- Push (docs/companion-push.md) ----
import { generateKeyPairSync, verify } from 'node:crypto';
async function pushEnv(options = {}) {
  const adminToken = 'adminToken' in options ? options.adminToken : hexId(), sent = [];
  let reply = { status: 200, apnsId: 'apns-1' };
  const apns = 'apns' in options ? options.apns : { topic: 'com.freddai.companion', send: async req => { sent.push(req); return reply; } };
  const server = createRelay({ ...options, adminToken, apns }); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const push = (body, auth = adminToken) => fetch(`${origin}/v1/push`, { method: 'POST', headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { origin, push, sent, adminToken, setReply: r => { reply = r; }, stop: () => new Promise(r => server.close(r)) };
}
const pushBody = (extra = {}) => ({ platform: 'ios', token: 'ab12'.repeat(16), environment: 'sandbox', kind: 'threadDone', thread: 'thread-1', ...extra });

test('push delivers the exact APNs headers and payload per kind and environment', async () => {
  const env = await pushEnv();
  try {
    assert.equal((await (await fetch(`${env.origin}/health`)).json()).push, 'configured');
    const texts = { threadDone: 'A task finished', threadFailed: 'A task failed', needsApproval: 'A task needs your approval' };
    for (const [kind, text] of Object.entries(texts)) for (const environment of ['sandbox', 'production']) {
      const thread = `t-${kind}-${'é'.repeat(70)}`;
      const response = await env.push(pushBody({ kind, environment, thread }));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, apnsId: 'apns-1' });
      const req = env.sent.at(-1);
      assert.equal(req.environment, environment);
      assert.equal(req.token, 'ab12'.repeat(16));
      assert.equal(req.headers['apns-topic'], 'com.freddai.companion');
      assert.equal(req.headers['apns-push-type'], 'alert');
      assert.equal(req.headers['apns-priority'], '10');
      assert.ok(Math.abs(Number(req.headers['apns-expiration']) - (Date.now() / 1000 + 3600)) < 5);
      assert.ok(Buffer.byteLength(req.headers['apns-collapse-id']) <= 64);
      assert.ok(thread.startsWith(req.headers['apns-collapse-id']) && req.headers['apns-collapse-id'].length > 30);
      assert.equal(req.headers.authorization, undefined);
      assert.deepEqual(req.payload, { aps: { alert: { title: 'Freddai', body: text }, sound: 'default', 'thread-id': thread }, freddai: { v: 1, kind, thread } });
    }
    assert.equal(env.sent.length, 6);
  } finally { await env.stop(); }
});

test('push requires the admin token; mailbox tokens never authorize it', async () => {
  const env = await pushEnv();
  try {
    const mailboxToken = hexId();
    for (const auth of ['', 'nope', hexId(), mailboxToken, createHash('sha256').update(mailboxToken).digest('hex')]) {
      const response = await env.push(pushBody(), auth);
      assert.equal(response.status, 401); assert.deepEqual(await response.json(), { error: 'Unauthorized' });
    }
    const missing = await fetch(`${env.origin}/v1/push`, { method: 'POST', body: JSON.stringify(pushBody()) });
    assert.equal(missing.status, 401);
    assert.equal(env.sent.length, 0);
  } finally { await env.stop(); }
});

test('push can report a routine failure before it has a thread', async () => {
  const env = await pushEnv();
  try {
    const response = await env.push(pushBody({ kind: 'threadFailed', thread: null }));
    assert.equal(response.status, 200);
    const [request] = env.sent;
    assert.equal(request.headers['apns-collapse-id'], undefined);
    assert.equal(request.payload.aps['thread-id'], undefined);
    assert.equal(request.payload.aps.alert.body, 'A task failed');
    assert.equal(request.payload.freddai.thread, null);
  } finally { await env.stop(); }
});

test('push validation names the field', async () => {
  const env = await pushEnv();
  try {
    const cases = [
      [pushBody({ platform: 'android' }), /^platform must be ios$/],
      [pushBody({ token: 'ABCD' }), /^token /], [pushBody({ token: '' }), /^token /], [pushBody({ token: 'a'.repeat(257) }), /^token /], [pushBody({ token: 12 }), /^token /],
      [pushBody({ environment: 'dev' }), /^environment /],
      [pushBody({ kind: 'hello' }), /^kind /],
      [pushBody({ thread: '' }), /^thread /], [pushBody({ thread: 'x'.repeat(129) }), /^thread /], [pushBody({ thread: 5 }), /^thread /],
      [pushBody({ pad: 'x'.repeat(2100) }), /^body /], ['not json', /^body /],
    ];
    for (const [body, pattern] of cases) {
      const response = await env.push(body);
      assert.equal(response.status, 400); assert.match((await response.json()).error, pattern);
    }
    assert.equal(env.sent.length, 0);
  } finally { await env.stop(); }
});

test('push maps APNs failures: unregistered tokens to 410, anything else to 502', async () => {
  const env = await pushEnv();
  try {
    for (const [status, reason] of [[410, 'Unregistered'], [400, 'BadDeviceToken'], [400, 'DeviceTokenNotForTopic']]) {
      env.setReply({ status, reason });
      const response = await env.push(pushBody());
      assert.equal(response.status, 410); assert.deepEqual(await response.json(), { error: 'unregistered' });
    }
    env.setReply({ status: 500, reason: 'InternalServerError' });
    let response = await env.push(pushBody());
    assert.equal(response.status, 502); assert.deepEqual(await response.json(), { error: 'apns 500 InternalServerError' });
    env.setReply({ status: 403, reason: 'ExpiredProviderToken' });
    response = await env.push(pushBody());
    assert.equal(response.status, 502); assert.deepEqual(await response.json(), { error: 'apns 403 ExpiredProviderToken' });
  } finally { await env.stop(); }
});

test('push is 503 when APNs is unconfigured or the relay is public', async () => {
  const unconfigured = await pushEnv({ apns: undefined });
  try {
    assert.equal((await (await fetch(`${unconfigured.origin}/health`)).json()).push, 'unconfigured');
    const response = await unconfigured.push(pushBody());
    assert.equal(response.status, 503); assert.deepEqual(await response.json(), { error: 'Push not configured' });
  } finally { await unconfigured.stop(); }
  const open = await pushEnv({ adminToken: undefined });
  try {
    assert.equal((await (await fetch(`${open.origin}/health`)).json()).push, 'unconfigured');
    for (const auth of ['', hexId()]) assert.equal((await open.push(pushBody(), auth)).status, 503);
    assert.equal(open.sent.length, 0);
  } finally { await open.stop(); }
});

test('push is rate limited to 60 per minute per address, separately from requests', async () => {
  const env = await pushEnv();
  try {
    for (let i = 0; i < 60; i++) assert.equal((await env.push(pushBody())).status, 200, `push ${i}`);
    const limited = await env.push(pushBody());
    assert.equal(limited.status, 429); assert.deepEqual(await limited.json(), { error: 'Rate limited' });
    assert.equal(env.sent.length, 60);
    // The general request limiter is unaffected.
    assert.equal((await fetch(`${env.origin}/v1/admission`, { method: 'POST', headers: { Authorization: `Bearer ${env.adminToken}` }, body: JSON.stringify({ mailboxes: [] }) })).status, 200);
  } finally { await env.stop(); }
});

test('APNs JWT is ES256 with kid/iss/iat and verifies against the public key', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const jwt = apnsJwt({ keyId: 'KEY123', teamId: 'BSH2UEDLU5', privateKey: pem }, 1_700_000_000);
  const [header, claims, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'ES256', kid: 'KEY123' });
  assert.deepEqual(JSON.parse(Buffer.from(claims, 'base64url')), { iss: 'BSH2UEDLU5', iat: 1_700_000_000 });
  assert.equal(Buffer.from(signature, 'base64url').length, 64);
  assert.ok(verify('sha256', Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
});

test('APNs env config is all-or-nothing and accepts escaped newlines', () => {
  assert.equal(apnsConfigFromEnv({}), undefined);
  assert.throws(() => apnsConfigFromEnv({ FREDDAI_APNS_KEY_ID: 'K', FREDDAI_APNS_TEAM_ID: 'T', FREDDAI_APNS_TOPIC: 'com.freddai.companion' }), /FREDDAI_APNS_PRIVATE_KEY/);
  const pem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const config = apnsConfigFromEnv({ FREDDAI_APNS_KEY_ID: 'K', FREDDAI_APNS_TEAM_ID: 'T', FREDDAI_APNS_PRIVATE_KEY: pem.replace(/\n/g, '\\n'), FREDDAI_APNS_TOPIC: 'com.freddai.companion' });
  assert.equal(config.privateKey, pem);
  // A real config builds the HTTP/2 client lazily: no connection until a push.
  const server = createRelay({ adminToken: hexId(), apns: config }); server.close();
  assert.throws(() => createRelay({ adminToken: hexId(), apns: { ...config, privateKey: 'garbage' } }));
});

async function longPollEnv(options) {
  const server = createRelay(options); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const token = randomBytes(32).toString('hex'), mailbox = createHash('sha256').update(token).digest('hex');
  const base = `http://127.0.0.1:${server.address().port}/v1/mailboxes/${mailbox}`;
  const call = (path, method = 'GET', body, signal) => fetch(base + path, { method, signal, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const id = randomBytes(32).toString('hex'), envelope = { nonce: randomBytes(12).toString('hex'), ciphertext: randomBytes(32).toString('hex') };
  const close = () => new Promise(r => { server.closeAllConnections?.(); server.close(r); });
  return { server, call, id, envelope, close, base };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
test('health advertises longPoll', async () => {
  const { server, close } = await longPollEnv();
  try { assert.equal((await (await fetch(`http://127.0.0.1:${server.address().port}/health`)).json()).longPoll, true); } finally { await close(); }
});
test('long-poll on requests wakes when a request arrives, and times out with the old empty shape', async () => {
  const { server, call, id, envelope, close } = await longPollEnv({ maxWaitSeconds: 1 });
  try {
    let started = Date.now();
    const parked = call('/requests?wait=20');
    await sleep(100); assert.equal(server.longPollWaiters(), 1);
    assert.equal((await call(`/requests/${id}`, 'POST', { id, envelope })).status, 200);
    assert.deepEqual(await (await parked).json(), [{ id, envelope }]);
    assert.ok(Date.now() - started < 800, 'woke immediately');
    assert.equal(server.longPollWaiters(), 0);
    // Requests already waiting are returned at once without holding.
    started = Date.now(); assert.equal((await (await call('/requests?wait=20')).json()).length, 1); assert.ok(Date.now() - started < 300);
    // Empty mailbox: held for the (capped to 1 s) wait, then answered exactly as before.
    const other = await longPollEnv({ maxWaitSeconds: 1 });
    try {
      started = Date.now(); const r = await other.call('/requests?wait=20');
      assert.equal(r.status, 200); assert.deepEqual(await r.json(), []);
      assert.ok(Date.now() - started >= 900 && Date.now() - started < 3000, 'wait capped by maxWaitSeconds');
      assert.equal(other.server.longPollWaiters(), 0);
    } finally { await other.close(); }
  } finally { await close(); }
});
test('long-poll on responses wakes on the response, times out with 202, and ignores wait for unknown ids', async () => {
  const { server, call, id, envelope, close } = await longPollEnv({ maxWaitSeconds: 1 });
  try {
    assert.equal((await call(`/requests/${id}`, 'POST', { id, envelope })).status, 200);
    const parked = call(`/responses/${id}?wait=20`);
    await sleep(100); assert.equal(server.longPollWaiters(), 1);
    assert.equal((await call(`/responses/${id}`, 'POST', { id, envelope })).status, 200);
    const woke = await parked; assert.equal(woke.status, 200); assert.deepEqual(await woke.json(), { id, envelope });
    assert.equal(server.longPollWaiters(), 0);
    const id2 = randomBytes(32).toString('hex');
    assert.equal((await call(`/requests/${id2}`, 'POST', { id: id2, envelope })).status, 200);
    const started = Date.now(); const waiting = await call(`/responses/${id2}?wait=20`);
    assert.equal(waiting.status, 202); assert.deepEqual(await waiting.json(), { waiting: true });
    assert.ok(Date.now() - started >= 900);
    const unknown = randomBytes(32).toString('hex'), t = Date.now();
    assert.equal((await call(`/responses/${unknown}?wait=20`)).status, 202); assert.ok(Date.now() - t < 300);
  } finally { await close(); }
});
test('without wait the mailbox answers immediately as before, and bad wait values are ignored', async () => {
  const { server, call, close } = await longPollEnv();
  try {
    for (const q of ['', '?wait=0', '?wait=abc', '?wait=-5']) {
      const t = Date.now(); const r = await call(`/requests${q}`);
      assert.equal(r.status, 200); assert.deepEqual(await r.json(), []); assert.ok(Date.now() - t < 300, q);
    }
    assert.equal(server.longPollWaiters(), 0);
  } finally { await close(); }
});
test('long-poll auth is checked before holding and a disconnect releases the waiter', async () => {
  const { server, call, base, close } = await longPollEnv();
  try {
    const bad = await fetch(`${base}/requests?wait=20`, { headers: { Authorization: `Bearer ${randomBytes(32).toString('hex')}` } });
    assert.equal(bad.status, 401); assert.equal(server.longPollWaiters(), 0);
    const abort = new AbortController();
    const parked = call('/requests?wait=20', 'GET', undefined, abort.signal).catch(() => 'aborted');
    await sleep(100); assert.equal(server.longPollWaiters(), 1);
    abort.abort(); assert.equal(await parked, 'aborted');
    await sleep(100); assert.equal(server.longPollWaiters(), 0);
  } finally { await close(); }
});
test('long-poll holds are capped per mailbox and answered normally beyond the cap', async () => {
  const { server, call, close } = await longPollEnv({ maxWaitersPerKey: 2, maxWaitSeconds: 1 });
  try {
    const held = [call('/requests?wait=1'), call('/requests?wait=1')];
    await sleep(100); assert.equal(server.longPollWaiters(), 2);
    const t = Date.now(); const extra = await call('/requests?wait=1');
    assert.deepEqual(await extra.json(), []); assert.ok(Date.now() - t < 300, 'over the cap: answered at once');
    for (const r of await Promise.all(held)) assert.deepEqual(await r.json(), []);
    assert.equal(server.longPollWaiters(), 0);
  } finally { await close(); }
});
