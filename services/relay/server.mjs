// An ephemeral ciphertext mailbox. Run one replica behind an HTTPS reverse proxy.
// Never log request headers, mailbox identifiers, or payloads.
import { createServer } from 'node:http';
import { createHash, createPrivateKey, sign, timingSafeEqual } from 'node:crypto';
import { connect as http2Connect, constants as http2Constants } from 'node:http2';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
const TTL = 120_000, MAX_BYTES = 64 * 1024 * 1024, REQUEST_LIMIT = 300 * 1024, RESPONSE_LIMIT = 16 * 1024 * 1024;
const hex64 = /^[a-f0-9]{64}$/;
const envelopeValid = e => e && /^[a-f0-9]{24}$/.test(e.nonce) && typeof e.ciphertext === 'string' && e.ciphertext.length >= 32 && e.ciphertext.length % 2 === 0 && /^[a-f0-9]+$/.test(e.ciphertext);
const TUNNEL_DEFAULTS = { pairTimeoutMs: 30_000, idleTimeoutMs: 600_000, maxMessage: 1024 * 1024, maxSessionsPerMailbox: 4, maxPending: 64, maxSessions: 64, maxQueuedBytes: 16 * 1024 * 1024, maxWaiters: 128, maxWaitersPerKey: 4, maxWaitSeconds: 25, maxBufferedBytes: 32 * 1024 * 1024, upgradeLimit: 120, pushLimit: 60, highWater: 4 * 1024 * 1024, lowWater: 1024 * 1024, queueLimit: 4 * 1024 * 1024 };
const authorized = (token, mailbox) => hex64.test(token) && timingSafeEqual(Buffer.from(createHash('sha256').update(token).digest('hex')), Buffer.from(mailbox));
const closable = code => (code >= 1000 && code <= 1011 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999);
// APNs push (docs/companion-push.md). The relay chooses the visible text by kind and
// never sees conversation content. Nothing about pushes (tokens, payloads) is logged.
const APNS_ORIGINS = { production: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' };
const PUSH_TEXT = { threadDone: 'A task finished', threadFailed: 'A task failed', needsApproval: 'A task needs your approval' };
const UNREGISTERED = new Set(['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic']);
const APNS_ENV = { keyId: 'FREDDAI_APNS_KEY_ID', teamId: 'FREDDAI_APNS_TEAM_ID', privateKey: 'FREDDAI_APNS_PRIVATE_KEY', topic: 'FREDDAI_APNS_TOPIC' };
const b64url = value => Buffer.from(value).toString('base64url');
export function apnsJwt({ keyId, teamId, privateKey }, iat = Math.floor(Date.now() / 1000)) {
  const data = `${b64url(JSON.stringify({ alg: 'ES256', kid: keyId }))}.${b64url(JSON.stringify({ iss: teamId, iat }))}`;
  return `${data}.${sign('sha256', Buffer.from(data), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}
// All four variables → config; none → undefined; partial → throw naming the missing one.
export function apnsConfigFromEnv(env = process.env) {
  const missing = Object.values(APNS_ENV).filter(name => !env[name]);
  if (missing.length === 4) return undefined;
  if (missing.length) throw new Error(`Partial APNs configuration: set ${missing.join(', ')}`);
  const config = Object.fromEntries(Object.entries(APNS_ENV).map(([key, name]) => [key, env[name]]));
  config.privateKey = config.privateKey.replace(/\\n/g, '\n');
  return config;
}
function truncateBytes(text, max) {
  const chars = [...text]; while (Buffer.byteLength(chars.join('')) > max) chars.pop();
  return chars.join('');
}
function apnsClient({ keyId, teamId, privateKey }) {
  const key = createPrivateKey(privateKey); // throws at startup on a malformed key
  const sessions = new Map();
  let jwt, jwtAt = 0;
  const bearer = () => { if (!jwt || Date.now() - jwtAt >= 50 * 60_000) { jwt = apnsJwt({ keyId, teamId, privateKey: key }); jwtAt = Date.now(); } return jwt; };
  function session(origin) {
    let s = sessions.get(origin);
    if (s && !s.closed && !s.destroyed) return s;
    s = http2Connect(origin); s.unref();
    const drop = () => { if (sessions.get(origin) === s) sessions.delete(origin); };
    s.on('error', drop); s.on('close', drop); s.on('goaway', () => { drop(); s.close(); });
    sessions.set(origin, s);
    return s;
  }
  return {
    send: ({ environment, token, headers, payload }) => new Promise((resolve, reject) => {
      const req = session(APNS_ORIGINS[environment]).request({ ':method': 'POST', ':path': `/3/device/${token}`, authorization: `bearer ${bearer()}`, 'content-type': 'application/json', ...headers });
      let status, apnsId; const chunks = [];
      req.setTimeout(10_000, () => { req.close(http2Constants.NGHTTP2_CANCEL); reject(new Error('timeout')); });
      req.on('response', h => { status = h[':status']; apnsId = h['apns-id']; });
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => { let reason; try { reason = JSON.parse(Buffer.concat(chunks)).reason; } catch {} resolve({ status, apnsId, reason }); });
      req.on('error', reject);
      req.end(JSON.stringify(payload));
    }),
    close: () => { for (const s of sessions.values()) s.close(); sessions.clear(); },
  };
}
function pushInvalid(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'body must be a JSON object';
  if (v.platform !== 'ios') return 'platform must be ios';
  if (typeof v.token !== 'string' || !/^[a-f0-9]{1,256}$/.test(v.token)) return 'token must be lowercase hex, 1..256 chars';
  if (v.environment !== 'sandbox' && v.environment !== 'production') return 'environment must be sandbox or production';
  if (!Object.hasOwn(PUSH_TEXT, v.kind)) return 'kind must be threadDone, threadFailed or needsApproval';
  if (v.thread !== null && (typeof v.thread !== 'string' || v.thread.length < 1 || v.thread.length > 128)) return 'thread must be null or a string of 1..128 chars';
}
export function createRelay(options = {}) {
  const T = { ...TUNNEL_DEFAULTS, ...options };
  const boxes = new Map(), rates = new Map(), upgradeRates = new Map(), pushRates = new Map(), admitted = new Map();
  const adminToken = options.adminToken;
  if (adminToken !== undefined && !hex64.test(adminToken)) throw new Error('Invalid relay admission configuration');
  const admissionTtlMs = options.admissionTtlMs ?? 180_000;
  // { send } is a test double; otherwise { keyId, teamId, privateKey, topic } → real HTTP/2 client.
  const apns = options.apns && (typeof options.apns.send === 'function' ? options.apns : apnsClient(options.apns));
  const apnsTopic = options.apns?.topic ?? 'com.freddai.companion';
  const pushReady = Boolean(apns && adminToken);
  const allowed = mailbox => !adminToken || (admitted.get(mailbox) || 0) > Date.now();
  function rateAllowed(map, key, limit) {
    let rate = map.get(key);
    if (!rate || rate.until <= Date.now()) {
      if (!rate && map.size >= 4096) return false;
      map.set(key, rate = { until: Date.now() + 60_000, count: 0 });
    }
    return ++rate.count <= limit;
  }
  // Long-poll: GETs carrying ?wait=<seconds> are parked here until something arrives, the wait
  // ends, or the client disconnects. Keys: `q:<mailbox>` (new request) and `r:<mailbox>/<id>` (response).
  const waiters = new Map(); let waiting = 0;
  function hold(key, seconds, res) {
    let set = waiters.get(key);
    if (waiting >= T.maxWaiters || (set?.size || 0) >= T.maxWaitersPerKey) return Promise.resolve();
    return new Promise(resolve => {
      if (!set) waiters.set(key, set = new Set());
      let timer;
      const release = () => {
        if (!set.delete(release)) return;
        waiting--; clearTimeout(timer); res.off('close', release);
        if (!set.size && waiters.get(key) === set) waiters.delete(key);
        resolve();
      };
      set.add(release); waiting++;
      timer = setTimeout(release, seconds * 1000);
      res.once('close', release);
    });
  }
  const wake = key => { for (const release of [...(waiters.get(key) || [])]) release(); };
  let bytes = 0, uploadBytes = 0, activeUploads = 0;
  function sweep() {
    const now = Date.now();
    for (const [key, box] of boxes) {
      for (const [id, record] of box) if (record.expires <= now) { bytes -= record.size; box.delete(id); }
      if (!box.size) boxes.delete(key);
    }
    for (const map of [rates, upgradeRates, pushRates]) for (const [key, rate] of map) if (rate.until <= now) map.delete(key);
    for (const [mailbox, expiry] of admitted) if (expiry <= now) admitted.delete(mailbox);
    if (adminToken) for (const [key, session] of sessions) if (!allowed(session.mailbox)) endSession(key, session, 4403);
  }
  const timer = setInterval(sweep, 10_000); timer.unref();
  const server = createServer(async (req, res) => {
    const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); };
    try {
      sweep();
      if (req.url === '/health' && req.method === 'GET') return send(200, { ok: true, admission: adminToken ? 'restricted' : 'public', push: pushReady ? 'configured' : 'unconfigured', revision: 'admission-v1', longPoll: true });
      const ip = req.socket.remoteAddress;
      // This address can be the hosting proxy. Never trust arbitrary forwarded headers.
      if (!rateAllowed(rates, ip, 3000)) return send(429, { error: 'Too many requests' });
      if (req.url === '/v1/admission' && req.method === 'POST') {
        const token = (req.headers.authorization || '').replace(/^Bearer /, '');
        if (!adminToken || !hex64.test(token) || !timingSafeEqual(Buffer.from(token), Buffer.from(adminToken))) return send(401, { error: 'Unauthorized' });
        if (activeUploads >= 8) return send(503, { error: 'Busy' });
        let size = 0; const chunks = [];
        activeUploads++;
        try {
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 2048) { send(413, { error: 'Too large' }); req.destroy(); return; }
            chunks.push(chunk);
          }
        } finally { activeUploads--; }
        let value; try { value = JSON.parse(Buffer.concat(chunks)); } catch { return send(400, { error: 'Invalid admission' }); }
        if (!Array.isArray(value?.mailboxes) || value.mailboxes.length > 16 || value.mailboxes.some(m => typeof m !== 'string' || !hex64.test(m))) return send(400, { error: 'Invalid admission' });
        const additions = new Set(value.mailboxes.filter(m => !admitted.has(m)));
        if (admitted.size + additions.size > 1024) return send(503, { error: 'Busy' });
        for (const mailbox of value.mailboxes) admitted.set(mailbox, Date.now() + admissionTtlMs);
        return send(200, { accepted: true });
      }
      if (req.url === '/v1/push' && req.method === 'POST') {
        // Public mode never accepts pushes: there is no credential to check.
        if (!adminToken) return send(503, { error: 'Push not configured' });
        const token = (req.headers.authorization || '').replace(/^Bearer /, '');
        if (!hex64.test(token) || !timingSafeEqual(Buffer.from(token), Buffer.from(adminToken))) return send(401, { error: 'Unauthorized' });
        if (!apns) return send(503, { error: 'Push not configured' });
        if (!rateAllowed(pushRates, ip, T.pushLimit)) return send(429, { error: 'Rate limited' });
        if (activeUploads >= 8) return send(503, { error: 'Busy' });
        let size = 0; const chunks = [];
        activeUploads++;
        try {
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 2048) { send(400, { error: 'body must be at most 2048 bytes' }); req.destroy(); return; }
            chunks.push(chunk);
          }
        } finally { activeUploads--; }
        let value; try { value = JSON.parse(Buffer.concat(chunks)); } catch { return send(400, { error: 'body must be JSON' }); }
        const invalid = pushInvalid(value);
        if (invalid) return send(400, { error: invalid });
        const { token: device, environment, kind, thread } = value;
        const headers = { 'apns-topic': apnsTopic, 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': String(Math.floor(Date.now() / 1000) + 3600) };
        const aps = { alert: { title: 'Freddai', body: PUSH_TEXT[kind] }, sound: 'default' };
        if (thread !== null) {
          headers['apns-collapse-id'] = truncateBytes(thread, 64);
          aps['thread-id'] = thread;
        }
        const payload = { aps, freddai: { v: 1, kind, thread } };
        let result;
        try { result = await apns.send({ environment, token: device, headers, payload }); } catch (error) { return send(502, { error: `apns error ${error?.message || 'unknown'}` }); }
        if (result?.status === 200) return send(200, { ok: true, apnsId: result.apnsId ?? null });
        if ((result?.status === 400 || result?.status === 410) && UNREGISTERED.has(result.reason)) return send(410, { error: 'unregistered' });
        return send(502, { error: `apns ${result?.status} ${result?.reason ?? ''}`.trim() });
      }
      const [path, query = ''] = (req.url || '').split('?', 2);
      const match = /^\/v1\/mailboxes\/([a-f0-9]{64})\/(requests|responses)(?:\/([a-f0-9]{64}))?$/.exec(path);
      if (!match) return send(404, { error: 'Unknown route' });
      const [, mailbox, kind, id] = match;
      const token = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (!authorized(token, mailbox)) return send(401, { error: 'Unauthorized' });
      if (!allowed(mailbox)) return send(403, { error: 'Mailbox not admitted' });
      let box = boxes.get(mailbox);
      if (req.method === 'GET') {
        const waitParam = Number(new URLSearchParams(query).get('wait'));
        const wait = Number.isFinite(waitParam) && waitParam > 0 ? Math.min(Math.ceil(waitParam), T.maxWaitSeconds) : 0;
        const pendingRequests = () => [...(boxes.get(mailbox)?.values() || [])].filter(r => !r.response).slice(0, 16).map(r => r.request);
        if (kind === 'requests' && !id) {
          if (wait && !pendingRequests().length) {
            await hold(`q:${mailbox}`, wait, res);
            if (res.destroyed) return;
            if (!allowed(mailbox)) return send(403, { error: 'Mailbox not admitted' });
          }
          return send(200, pendingRequests());
        }
        if (kind === 'responses' && id) {
          if (wait && box?.has(id) && !box.get(id).response) {
            await hold(`r:${mailbox}/${id}`, wait, res);
            if (res.destroyed) return;
            if (!allowed(mailbox)) return send(403, { error: 'Mailbox not admitted' });
          }
          const record = boxes.get(mailbox)?.get(id); return record?.response ? send(200, record.response) : send(202, { waiting: true });
        }
        return send(404, { error: 'Unknown route' });
      }
      if (req.method !== 'POST' || !id) return send(404, { error: 'Unknown route' });
      if (kind === 'responses' && !box?.has(id)) return send(404, { error: 'Request expired' });
      if (activeUploads >= 8) return send(503, { error: 'Busy' });
      const limit = kind === 'requests' ? REQUEST_LIMIT : RESPONSE_LIMIT;
      if (Number(req.headers['content-length']) > limit) return send(413, { error: 'Too large' });
      let size = 0; const chunks = [];
      activeUploads++;
      try {
        for await (const chunk of req) {
          if (size + chunk.length > limit || uploadBytes + chunk.length > 32 * 1024 * 1024) { send(413, { error: 'Too large' }); req.destroy(); return; }
          size += chunk.length; uploadBytes += chunk.length; chunks.push(chunk);
        }
      } finally { activeUploads--; uploadBytes -= size; }
      let data; try { data = JSON.parse(Buffer.concat(chunks).toString()); } catch { return send(400, { error: 'Invalid JSON' }); }
      if (data.id !== id || !envelopeValid(data.envelope)) return send(400, { error: 'Invalid envelope' });
      // Only retain the protocol fields; arbitrary extra data never enters storage.
      data = { id, envelope: { nonce: data.envelope.nonce, ciphertext: data.envelope.ciphertext } };
      box = boxes.get(mailbox); // Body streaming yielded; sweep or another request may have changed it.
      if (kind === 'responses') {
        const record = box?.get(id);
        if (!record) return send(404, { error: 'Request expired' });
        if (record.response) return send(200, { accepted: true });
        const responseSize = Buffer.byteLength(JSON.stringify(data));
        if (bytes - record.size + responseSize > MAX_BYTES) return send(503, { error: 'Busy' });
        bytes += responseSize - record.size; record.size = responseSize; record.request = null; record.response = data;
        wake(`r:${mailbox}/${id}`);
      } else {
        if (box?.has(id)) return send(200, { accepted: true });
        // Completed replies must remain available for safe retries, but they are
        // no longer queued work. Counting them against the 32 pending slots
        // prevented chunked file/voice uploads from advancing past step 32.
        const pending = box ? [...box.values()].filter(record => !record.response).length : 0;
        if (bytes + size > MAX_BYTES || (!box && boxes.size >= 1024) || pending >= 32 || (box?.size || 0) >= 4096) return send(503, { error: 'Busy' });
        if (!box) boxes.set(mailbox, box = new Map());
        box.set(id, { request: data, response: null, size, expires: Date.now() + TTL }); bytes += size;
        wake(`q:${mailbox}`);
      }
      send(200, { accepted: true });
    } catch { if (!res.headersSent) send(400, { error: 'Invalid request' }); else res.end(); }
  });

  // Preview tunnel: pairs one 'mac' and one 'device' socket per (mailbox, session)
  // and forwards binary messages verbatim. Nothing here is ever logged.
  const sessions = new Map(), perMailbox = new Map();
  let pending = 0, queuedBytes = 0;
  const wss = new WebSocketServer({ noServer: true, maxPayload: T.maxMessage, perMessageDeflate: false });
  function endSession(key, s, code, except) {
    if (s.ended) return; s.ended = true;
    clearTimeout(s.pairTimer); clearTimeout(s.idleTimer);
    if (!s.paired) pending--;
    sessions.delete(key);
    queuedBytes -= s.queued; s.queued = 0; s.queue = [];
    const n = (perMailbox.get(s.mailbox) || 1) - 1; if (n > 0) perMailbox.set(s.mailbox, n); else perMailbox.delete(s.mailbox);
    for (const ws of Object.values(s.sockets)) if (ws !== except && ws.readyState <= 1) {
      ws.close(closable(code) ? code : 1000);
      const deadline = setTimeout(() => ws.terminate(), 1000); deadline.unref();
      ws.once('close', () => clearTimeout(deadline));
    }
  }
  function attach(ws, key, mailbox, role) {
    ws.on('error', () => {});
    // ws closes with 1009 when a frame exceeds maxPayload; the contract says 4413.
    const close = ws.close.bind(ws); ws.close = (code, reason) => close(code === 1009 ? 4413 : code, reason);
    let s = sessions.get(key);
    if (s?.sockets[role]) return ws.close(4409);
    if (!s) {
      s = { mailbox, sockets: {}, paired: false, queue: [], queued: 0, ended: false };
      sessions.set(key, s); pending++; perMailbox.set(mailbox, (perMailbox.get(mailbox) || 0) + 1);
      s.pairTimer = setTimeout(() => endSession(key, s, 4408), T.pairTimeoutMs);
    }
    s.sockets[role] = ws;
    const peerOf = () => s.sockets[role === 'mac' ? 'device' : 'mac'];
    const touch = () => { clearTimeout(s.idleTimer); s.idleTimer = setTimeout(() => endSession(key, s, 1001), T.idleTimeoutMs); };
    const push = (to, buf, source = ws) => {
      // Bound aggregate outgoing buffers, not only each individual slow peer.
      let buffered = 0; for (const peer of wss.clients) buffered += peer.bufferedAmount;
      if (buffered + buf.length > T.maxBufferedBytes) return endSession(key, s, 4413);
      to.send(buf, { binary: true }, () => { if (source._paused && to.bufferedAmount < T.lowWater) { source._paused = false; source._socket?.resume(); } });
      if (to.bufferedAmount > T.highWater && !source._paused) { source._paused = true; source._socket?.pause(); }
    };
    if (s.sockets.mac && s.sockets.device) {
      s.paired = true; pending--; clearTimeout(s.pairTimer); touch();
      for (const [from, buf] of s.queue) { const to = s.sockets[from === 'mac' ? 'device' : 'mac']; push(to, buf, s.sockets[from]); if (s.ended) return; }
      queuedBytes -= s.queued; s.queue = []; s.queued = 0;
    }
    ws.on('message', (data, isBinary) => {
      if (s.ended) return;
      if (!isBinary) return ws.close(4400);
      if (data.length > T.maxMessage) return ws.close(4413);
      if (s.paired) { touch(); return push(peerOf(), data); }
      if (s.queued + data.length > T.queueLimit || queuedBytes + data.length > T.maxQueuedBytes) return endSession(key, s, 4413);
      s.queued += data.length; queuedBytes += data.length;
      s.queue.push([role, data]);
    });
    ws.on('close', code => endSession(key, s, code, ws));
  }
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const deny = (status, text) => socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (!rateAllowed(upgradeRates, req.socket.remoteAddress, T.upgradeLimit)) return deny(429, 'Too Many Requests');
    const match = /^\/v1\/tunnels\/([a-f0-9]{64})\/([a-f0-9]{64})\?role=(mac|device)$/.exec(req.url || '');
    if (!match) return deny(404, 'Not Found');
    const [, mailbox, session, role] = match;
    if (!authorized((req.headers.authorization || '').replace(/^Bearer /, ''), mailbox)) return deny(401, 'Unauthorized');
    if (!allowed(mailbox)) return deny(403, 'Forbidden');
    const key = `${mailbox}/${session}`, existing = sessions.get(key);
    if (!existing) {
      if ((perMailbox.get(mailbox) || 0) >= T.maxSessionsPerMailbox) return deny(429, 'Too Many Requests');
      if (sessions.size >= T.maxSessions) return deny(503, 'Service Unavailable');
      if (pending >= T.maxPending) return deny(503, 'Service Unavailable');
    }
    wss.handleUpgrade(req, socket, head, ws => attach(ws, key, mailbox, role));
  });
  const closeServer = server.close.bind(server);
  server.close = cb => { for (const set of [...waiters.values()]) for (const release of [...set]) release();
    for (const [key, s] of [...sessions]) { endSession(key, s, 1001); for (const ws of Object.values(s.sockets)) ws.terminate(); } return closeServer(cb); };
  server.longPollWaiters = () => waiting; // diagnostics/tests only
  server.requestTimeout = 15_000; server.headersTimeout = 10_000; server.maxConnections = 256;
  server.on('close', () => { clearInterval(timer); apns?.close?.(); });
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const adminToken = process.env.FREDDAI_RELAY_ADMIN_TOKEN;
  if (!adminToken && process.env.FREDDAI_RELAY_ALLOW_PUBLIC !== '1') throw new Error('Set relay admission credentials (or explicitly enable public mode)');
  const server = createRelay({ adminToken, apns: apnsConfigFromEnv() });
  server.listen(Number(process.env.PORT || 8787), process.env.HOST || '0.0.0.0');
  process.on('SIGTERM', () => { server.close(); setTimeout(() => process.exit(0), 5000).unref(); });
}
