// Read-only group recorder: appends watched groups' text to <dir>/groups/<jid>.jsonl. Never sends or acknowledges anything.
import { mkdir, readFile, writeFile, rename, appendFile, chmod } from 'node:fs/promises';
import path from 'node:path';

export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const PRUNE_EVERY_MS = 60 * 60 * 1000;

export const isGroupJid = jid => typeof jid === 'string' && /^[0-9A-Za-z._-]+@g\.us$/.test(jid);

// `message` should already be normalized (normalizeMessageContent) so ephemeral/view-once wrappers are gone.
export function extractText(message) {
  const text = message?.conversation
    || message?.extendedTextMessage?.text
    || message?.imageMessage?.caption
    || message?.videoMessage?.caption
    || message?.documentMessage?.caption;
  return typeof text === 'string' && text.trim() ? text : null;
}

// Group names are matched loosely: WhatsApp shows "Boost Linkedin" where the owner may type "Boost LinkedIn".
export const groupKey = name => String(name).replace(/[\u200e\u200f\u202a-\u202e]/g, '').trim().toLowerCase();
export function isWatched(subject, watch) {
  return typeof subject === 'string' && Array.isArray(watch) && watch.some(w => groupKey(w) === groupKey(subject));
}

export function timestampMs(raw, now = Date.now()) {
  const seconds = Number(raw?.toString?.() ?? raw);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : now;
}

export function parseLines(content) {
  const records = [];
  for (const line of content.split('\n')) {
    if (!line) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record.id === 'string' && Number.isFinite(record.ts)) records.push(record);
    } catch { /* a torn line from a crash is dropped */ }
  }
  return records;
}

export function pruneRecords(records, now, retention = RETENTION_MS) {
  return records.filter(r => r.ts >= now - retention);
}

export async function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
}

export async function readWatch(dir) {
  try {
    const value = JSON.parse(await readFile(path.join(dir, 'groups', 'watch.json'), 'utf8'));
    return Array.isArray(value) ? value.filter(v => typeof v === 'string') : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function createRecorder(dir, now = () => Date.now()) {
  const groups = path.join(dir, 'groups');
  const state = new Map(); // jid -> {ids:Set, lastPrune:number}
  let queue = Promise.resolve();
  async function load(jid, file) {
    let entry = state.get(jid);
    if (!entry) {
      const content = await readFile(file, 'utf8').catch(e => { if (e.code === 'ENOENT') return ''; throw e; });
      entry = { ids: new Set(parseLines(content).map(r => r.id)), lastPrune: 0 };
      state.set(jid, entry);
    }
    return entry;
  }
  async function recordNow(jid, record) {
    await mkdir(groups, { recursive: true, mode: 0o700 });
    const file = path.join(groups, `${jid}.jsonl`);
    const entry = await load(jid, file);
    if (entry.ids.has(record.id)) return false;
    entry.ids.add(record.id);
    await appendFile(file, JSON.stringify(record) + '\n', { mode: 0o600 });
    if (now() - entry.lastPrune >= PRUNE_EVERY_MS) {
      entry.lastPrune = now();
      const kept = pruneRecords(parseLines(await readFile(file, 'utf8')), now());
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, kept.map(r => JSON.stringify(r) + '\n').join(''), { mode: 0o600 });
      await rename(tmp, file);
      entry.ids = new Set(kept.map(r => r.id));
    }
    return true;
  }
  return {
    // Calls are serialized so an append never races the hourly rewrite.
    record(jid, record) {
      const run = queue.then(() => recordNow(jid, record));
      queue = run.catch(() => {});
      return run;
    },
  };
}
