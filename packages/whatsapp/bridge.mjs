// Private JSON-lines transport. QR values are credentials and belong only on the host pipe.
import { mkdir, chmod, readFile, rm, appendFile } from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import QRCode from 'qrcode';
import pino from 'pino';
import { createInterface } from 'node:readline';
import { makeWASocket, useMultiFileAuthState, DisconnectReason, generateMessageIDV2, normalizeMessageContent } from '@whiskeysockets/baileys';
import { route, formatReply, splitReply } from './channel.mjs';
import { isGroupJid, extractText, isWatched, timestampMs, readWatch, writeJsonAtomic, createRecorder } from './groups.mjs';

process.umask(0o077);
const dir = process.argv[2];
if (!dir || !path.isAbsolute(dir)) throw Error('Expected absolute WhatsApp data directory');
const session = path.join(dir, 'session');
await mkdir(session, { recursive: true, mode: 0o700 });
await chmod(session, 0o700);
const emit = (event, fields = {}) => process.stdout.write(JSON.stringify({ event, ...fields }) + '\n');
const {state, saveCreds} = await useMultiFileAuthState(session);
const socket = makeWASocket({ logger: pino({level:'warn'}, process.stderr), auth: state, markOnlineOnConnect: false, syncFullHistory: false });
// Record fingerprints before dispatch so replayed notifications and our own replies stay inert after a restart.
const journal = path.join(session, 'delivery-journal');
const seen = new Set((await readFile(journal, 'utf8').catch(e => {
  if (e.code === 'ENOENT') return '';
  throw e;
})).split('\n'));
const fingerprint = (...fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
async function remember(key) {
  if (seen.has(key)) return false;
  seen.add(key);
  await appendFile(journal, key + '\n', {mode: 0o600});
  return true;
}
const sent = {has: id => seen.has(fingerprint('sent', id))};
const chats = new Map();
socket.ev.on('creds.update', saveCreds);
let disconnecting = false;
socket.ev.on('connection.update', async ({qr, connection, lastDisconnect}) => {
  if (qr) emit('whatsapp.waiting_for_scan', {qr: await QRCode.toDataURL(qr, {width: 360})});
  if (connection === 'open') {
    emit('whatsapp.connected', {jid: socket.user.id});
    refreshGroups().catch(error => emit('whatsapp.groups_failed', {reason: error.message}));
  }
  if (connection === 'close' && !disconnecting) {
    const status = lastDisconnect?.error?.output?.statusCode;
    const logout = status === DisconnectReason.loggedOut;
    emit(logout ? 'whatsapp.logged_out' : 'whatsapp.disconnected', {status});
    if (logout) await rm(session, {recursive: true, force: true});
    process.exitCode = logout ? 42 : 1;
    process.stdout.write('', () => process.exit());
  }
});
async function send(chat, text) {
  for (const part of splitReply(formatReply(text))) {
    const messageId = generateMessageIDV2(socket.user.id);
    await remember(fingerprint('sent', messageId));
    await socket.sendMessage(chat, { text: part }, { messageId });
  }
}
async function allowedNumbers() {
  try {
    const values = JSON.parse(await readFile(path.join(dir, 'allowlist.json'), 'utf8'));
    if (!Array.isArray(values)) throw Error('Invalid WhatsApp allowlist');
    return values;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}
// Read-only group capture: subject index plus an opt-in recording of watched groups (watch.json).
const subjects = new Map();
const recorder = createRecorder(dir);
const groupsDir = path.join(dir, 'groups');
async function writeIndex() {
  await mkdir(groupsDir, {recursive: true, mode: 0o700});
  await writeJsonAtomic(path.join(groupsDir, 'index.json'), Object.fromEntries(subjects));
}
async function refreshGroups() {
  const all = await socket.groupFetchAllParticipating();
  for (const group of Object.values(all)) if (group?.id && group.subject) subjects.set(group.id, group.subject);
  await writeIndex();
}
async function mergeGroups(updates) {
  let changed = false;
  for (const group of updates) {
    if (group?.id && group.subject && subjects.get(group.id) !== group.subject) { subjects.set(group.id, group.subject); changed = true; }
  }
  if (changed) await writeIndex();
}
for (const event of ['groups.upsert', 'groups.update']) {
  socket.ev.on(event, updates => mergeGroups(updates).catch(error => emit('whatsapp.groups_failed', {reason: error.message})));
}
async function recordGroupMessage({key, message, pushName, messageTimestamp}) {
  const watch = await readWatch(dir);
  if (!watch.length) return;
  let subject = subjects.get(key.remoteJid);
  if (!subject) {
    subject = (await socket.groupMetadata(key.remoteJid))?.subject;
    if (subject) { subjects.set(key.remoteJid, subject); await writeIndex(); }
  }
  if (!isWatched(subject, watch) || !key.id) return;
  const text = extractText(normalizeMessageContent(message));
  if (!text) return;
  const sender = pushName || key.participant || key.participantAlt || (key.fromMe ? 'me' : 'unknown');
  await recorder.record(key.remoteJid, {id: key.id, ts: timestampMs(messageTimestamp), sender, text});
}
socket.ev.on('messages.upsert', async ({type, messages}) => {
  let allowed;
  for (const {key, message, pushName, messageTimestamp} of messages) {
    if (isGroupJid(key.remoteJid)) {
      try { await recordGroupMessage({key, message, pushName, messageTimestamp}); }
      catch (error) { emit('whatsapp.groups_failed', {reason: error.message}); }
    }
    if (type !== 'notify') continue;
    allowed ??= await allowedNumbers();
    const identity = {...key};
    if (key.remoteJid?.endsWith('@lid')) {
      identity.remoteJid = key.remoteJidAlt ?? await socket.signalRepository.lidMapping.getPNForLID(key.remoteJid);
    }
    const target = route(identity, socket.user?.id, allowed, sent);
    if (!target) { emit('whatsapp.ignored', {id: key.id}); continue; }
    if (!(await remember(fingerprint('received', target.conversation, key.id)))) continue;
    const body = normalizeMessageContent(message);
    const text = body?.conversation || body?.extendedTextMessage?.text;
    if (text) {
      chats.set(target.conversation, key.remoteJid);
      emit('whatsapp.message', {account: socket.user.id.split(/[:@]/)[0], conversation: target.conversation, id: key.id, text});
    } else if (body?.audioMessage || body?.imageMessage) {
      try { await send(key.remoteJid, 'Master Chief can read text here. Voice notes and images are not supported yet.'); }
      catch (error) { emit('whatsapp.send_failed', {reason: error.message}); }
    }
  }
});
for await (const line of createInterface({input: process.stdin})) {
  const command = JSON.parse(line);
  if (command.action === 'disconnect') {
    disconnecting = true;
    try { if (socket.user) await socket.logout(); }
    finally { await rm(session, {recursive: true, force: true}); }
    break;
  }
  if (command.action === 'reply') {
    try {
      const chat = chats.get(command.conversation);
      if (!chat) throw Error('Unknown chat');
      const number = command.conversation.slice('whatsapp:'.length);
      if (number !== '+' + socket.user.id.split(/[:@]/)[0] && !(await allowedNumbers()).includes(number)) {
        emit('whatsapp.ignored', {reason: 'access_revoked_before_reply'});
        continue;
      }
      await send(chat, command.text);
    } catch (error) { emit('whatsapp.send_failed', {reason: error.message}); }
  }
}
process.exit(0);
