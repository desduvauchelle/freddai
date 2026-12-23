// Static contract between the phone's Scout client and the Mac. The phone does not call Tauri commands: it posts companion operations
// (`client.scout(operation, input)` -> `/v1/composer {operation, input}`). The Mac allows only the operations in `SCOUT_PHONE_OPERATIONS`
// (apps/native/src-tauri/src/companion_operations.rs), answers the file operations itself and forwards every other one to the core host
// with `input` UNCHANGED as the host payload (companion_server.rs `companion_scout`). So the phone's argument keys must be the HOST's keys
// (snake_case JSON, bare object, never `{params: ...}`), not the desktop Tauri parameter names the desktop contract test checks.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CompanionClient } from '../companion';
import * as scout from './scout-client';
import { createBucketEdit } from './buckets-edit';
import type { Bucket } from '../../desktop/scout/types';

const ROOT = resolve(__dirname, '../../../../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const OPERATIONS_RS = read('apps/native/src-tauri/src/companion_operations.rs');
const SERVER_RS = read('apps/native/src-tauri/src/companion_server.rs');
const FILES_RS = read('apps/native/src-tauri/src/scout_files.rs');
const DESKTOP_RS = read('apps/native/src-tauri/src/desktop.rs');
const CORE = ['scout_auto.rs', 'scout_mail_host.rs', 'scout_notes.rs', 'scout_feed.rs', 'openrouter.rs'].map(f => read(`crates/core/src/${f}`)).join('\n');
const CLIENT_TS = readFileSync(join(__dirname, 'scout-client.ts'), 'utf8');

const rustList = (name: string): string[] => {
  const m = new RegExp(`${name}[^=]*=\\s*(?:&)?\\[([^\\]]*)\\]`).exec(OPERATIONS_RS) ?? new RegExp(`${name}[^=]*=\\s*(?:&)?\\[([^\\]]*)\\]`).exec(FILES_RS);
  if (!m) throw new Error(`${name} not found`);
  return [...m[1]!.matchAll(/"([^"]+)"/g)].map(x => x[1]!);
};
const PHONE_OPERATIONS = new Set(rustList('SCOUT_PHONE_OPERATIONS'));
const PHONE_WRITABLE = rustList('SCOUT_PHONE_WRITABLE_FILES');
const READABLE = rustList('SCOUT_FILE_NAMES');

function matching(text: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const o = text[open]!, c = pairs[o]!;
  let depth = 0;
  for (let i = open; i < text.length; i++) { if (text[i] === o) depth++; else if (text[i] === c && --depth === 0) return i; }
  throw new Error(`unbalanced ${o}`);
}
/** Top-level keys of the object literal at `open`; `spread` when it holds `...x`. */
function objectKeys(text: string, open: number): { keys: string[]; spread: boolean } {
  const inner = text.slice(open + 1, matching(text, open));
  const keys: string[] = []; let spread = false, depth = 0, cur = '';
  const flush = () => {
    const part = cur.trim(); cur = '';
    if (part.startsWith('...')) { spread = true; return; }
    const k = /^(?:'([^']+)'|(\w+))\s*(?::|$)/.exec(part);
    if (k) keys.push(k[1] ?? k[2]!);
  };
  for (const ch of inner) {
    if ('({['.includes(ch)) depth++;
    if (')}]'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) flush(); else cur += ch;
  }
  flush();
  return { keys, spread };
}

interface PhoneCall { operation: string; line: number; keys: string[] | null; spread: boolean }
/** Every `need(client)<T>('op', ...)` in the phone client, with the literal keys of its input when it is an object literal. */
function phoneCalls(): PhoneCall[] {
  const calls: PhoneCall[] = [];
  for (const m of CLIENT_TS.matchAll(/'((?:scout|openrouter|connectors)_[a-z0-9_]+)'/g)) {
    const at = m.index!;
    if (!/\(\s*$/.test(CLIENT_TS.slice(Math.max(0, at - 3), at)) && !CLIENT_TS.slice(0, at).trimEnd().endsWith('(')) continue;
    const before = CLIENT_TS.slice(0, at).trimEnd();
    if (!/>\($/.test(before) && !/\)\($/.test(before)) continue;
    const rest = CLIENT_TS.slice(at + m[0].length);
    const direct = /^\s*,\s*\{/.exec(rest);
    const args = direct ? objectKeys(CLIENT_TS, at + m[0].length + direct[0].length - 1) : null;
    calls.push({ operation: m[1]!, line: CLIENT_TS.slice(0, at).split('\n').length, keys: args?.keys ?? null, spread: args?.spread ?? false });
  }
  return calls;
}

/** Host JSON keys of a desktop command that builds its payload field by field (`json!({"bucket_id": bucket_id, ...})`). */
function desktopPayloadKeys(command: string): string[] | undefined {
  const at = DESKTOP_RS.indexOf(`fn ${command}(`);
  if (at < 0) return undefined;
  const body = DESKTOP_RS.slice(DESKTOP_RS.indexOf('{', DESKTOP_RS.indexOf(')', at)), at + 600);
  const m = /rpc\([^,]+,\s*"\w+",\s*json!\(\{([^}]*)\}\)/.exec(body);
  return m ? [...m[1]!.matchAll(/"(\w+)"\s*:/g)].map(x => x[1]!) : undefined;
}

/** Commands whose desktop wrapper forwards a bare `params` object: the host's own keys, pinned here and checked against the core source below. */
const PARAMS_COMMANDS: Record<string, { required: string[]; optional: string[] }> = {
  scout_notes_list: { required: [], optional: [] },
  scout_notes_get: { required: ['id'], optional: [] },
  scout_notes_mark_read: { required: ['id'], optional: [] },
  scout_feed_mark_read: { required: [], optional: ['ids', 'account', 'bucketId'] },
  scout_feed_list: { required: [], optional: ['limit', 'before', 'account'] },
  scout_mail_thread: { required: ['account'], optional: ['thread_id', 'message_id'] },
  scout_list_archived: { required: [], optional: ['account', 'accounts', 'query', 'pageToken', 'pageSize'] },
  scout_auto_delete_bucket: { required: ['bucket_id'], optional: [] },
  scout_auto_run_item: { required: ['bucket_id', 'revision', 'item_id', 'request_id'], optional: ['user_approved'] },
  // Not wrapped by desktop Tauri parameters either: `{model}` and the host's optional `kind`.
  openrouter_check_model: { required: ['model'], optional: ['kind'] },
  scout_sync_now: { required: [], optional: [] },
  scout_auto_state: { required: [], optional: [] },
  openrouter_status: { required: [], optional: [] },
  openrouter_decision_models: { required: [], optional: [] },
  connectors_status: { required: [], optional: [] },
  connectors_provider: { required: [], optional: [] },
  // Answered by the Mac's app process (companion_server.rs), keys read with `text(&input, "...")`.
  scout_inbox_read: { required: [], optional: [] },
  scout_sources_read: { required: [], optional: [] },
  scout_file_read: { required: ['name'], optional: [] },
  scout_sources_write: { required: ['content'], optional: [] },
  scout_file_write: { required: ['name', 'content'], optional: [] },
};
const hostShape = (op: string): { required: string[]; optional: string[] } | undefined => {
  if (PARAMS_COMMANDS[op]) return PARAMS_COMMANDS[op];
  const keys = desktopPayloadKeys(op);
  return keys ? { required: keys, optional: [] } : undefined;
};

const calls = phoneCalls();

describe('phone scout client vs the Mac (companion operations)', () => {
  it('finds the operations it checks', () => {
    expect(PHONE_OPERATIONS.size).toBe(28);
    expect(calls.length).toBeGreaterThan(25);
    expect(PHONE_WRITABLE).toEqual(['scout-buckets.json', 'scout-sources.json', 'scout-source-prefs.json']);
  });

  it('every operation the phone sends is on SCOUT_PHONE_OPERATIONS, and every allowed operation is used by the phone client', () => {
    expect(calls.filter(c => !PHONE_OPERATIONS.has(c.operation)).map(c => `${c.operation} (scout-client.ts:${c.line})`)).toEqual([]);
    const used = new Set(calls.map(c => c.operation));
    expect([...PHONE_OPERATIONS].filter(o => !used.has(o))).toEqual([]);
  });

  it('sends the host keys as a bare object (never wrapped in {params}) and every required key', () => {
    const problems: string[] = [];
    for (const c of calls) {
      const shape = hostShape(c.operation);
      if (!shape) { problems.push(`${c.operation} (scout-client.ts:${c.line}): no host payload shape known`); continue; }
      if (c.keys === null) continue; // input passed through from a typed argument; covered by the runtime test below
      const allowed = new Set([...shape.required, ...shape.optional]);
      for (const k of c.keys) if (!allowed.has(k)) problems.push(`${c.operation} (scout-client.ts:${c.line}) sends "${k}"; the host takes [${[...allowed].join(', ')}]`);
      if (!c.spread) for (const k of shape.required) if (!c.keys.includes(k)) problems.push(`${c.operation} (scout-client.ts:${c.line}) does not send required "${k}"`);
    }
    expect(problems).toEqual([]);
  });

  it('the pinned host keys exist in the core source that handles them', () => {
    const missing: string[] = [];
    for (const [op, shape] of Object.entries(PARAMS_COMMANDS)) {
      if (op.includes('_file_') || op.endsWith('_read') || op === 'scout_sources_write') continue; // app-process operations, checked below
      for (const k of [...shape.required, ...shape.optional]) if (!CORE.includes(`"${k}"`)) missing.push(`${op}: "${k}"`);
    }
    expect(missing).toEqual([]);
  });

  it('the Mac reads the file operations with these exact keys and accepts the files the phone writes', () => {
    // The Mac reads {name} and strips the absolute path from the reply (without_path) before it reaches the phone.
    expect(SERVER_RS).toMatch(/"scout_file_read" => \{\s*crate::scout_files::file_read\(root, text\(&input, "name"\)\?\)\.map\(without_path\)\s*\}/);
    expect(SERVER_RS).toMatch(/"scout_file_write" => \{\s*let name = text\(&input, "name"\)\?;/);
    expect(SERVER_RS).toContain('file_write(root, name, text(&input, "content")?)');
    expect(SERVER_RS).toMatch(/"scout_sources_write" => \{\s*crate::scout_files::sources_write\(root, text\(&input, "content"\)\?\)\.map\(without_path\)\s*\}/);
    // The host forwards the input untouched: no wrapping.
    expect(SERVER_RS).toContain('_ => host::call(root, operation, input)');
    // The phone writes buckets, source prefs and sources, reads them back through scout_file_read; the core file list covers all of them.
    for (const name of ['scout-buckets.json', 'scout-source-prefs.json', 'scout-sources.json']) { expect(PHONE_WRITABLE).toContain(name); expect(READABLE).toContain(name); }
    expect(CLIENT_TS).toContain('SCOUT_FILES.buckets');
    expect(CLIENT_TS).toContain('SCOUT_FILES.prefs');
    // The Mac answers {path, exists, content} with content a JSON *string* (std::fs::read_to_string), and strips the path for phones.
    expect(FILES_RS).toContain('json!({"path": path.to_string_lossy(), "exists": exists, "content": content})');
    expect(SERVER_RS).toContain('o.remove("path")');
  });
});

describe('the phone client at runtime sends exactly what the Mac reads', () => {
  const recording = (answer: (op: string, input: unknown) => unknown = () => ({})) => {
    const scoutFn = vi.fn(async (op: string, input?: unknown) => answer(op, input));
    return { client: { scout: scoutFn } as unknown as CompanionClient, scoutFn };
  };

  it('bucket save path: reads the raw text through scout_file_read {name}, writes through scout_file_write {name, content}', async () => {
    const file = '{"version":2,"buckets":[],"rulesLearned":[],"future":{"kept":true}}';
    const { client, scoutFn } = recording(op => op === 'scout_file_read' ? { exists: true, content: file } : { bytes: 1 });
    expect(await scout.readBucketsText(client)).toBe(file);
    await scout.writeBucketsText(client, file);
    expect(scoutFn.mock.calls).toEqual([
      ['scout_file_read', { name: 'scout-buckets.json' }],
      ['scout_file_write', { name: 'scout-buckets.json', content: file }],
    ]);
  });

  it('a bucket with more than one inbox is refused before anything is written (the Mac rejects it: a bucket belongs to exactly one inbox)', async () => {
    const { client, scoutFn } = recording(op => op === 'scout_file_read' ? { exists: true, content: '{"version":2,"buckets":[],"rulesLearned":[]}' } : { bytes: 1 });
    const multi = { id: 'b1', name: 'Multi', sourceIds: ['a', 'b'] } as unknown as Bucket;
    await expect(createBucketEdit(client, multi)).rejects.toThrow('A bucket belongs to exactly one inbox (got 2).');
    expect(scoutFn.mock.calls.filter(c => c[0] === 'scout_file_write')).toHaveLength(0);
  });

  it('a missing file reads as null, not as an empty copy', async () => {
    const { client } = recording(() => ({ exists: false, content: null }));
    expect(await scout.readBucketsText(client)).toBeNull();
  });

  it('feed: limit, before and account reach the Mac as a bare object, and account is left out when unset', async () => {
    const { client, scoutFn } = recording(() => ({ entries: [] }));
    await scout.listFeed(client, { limit: 20, before: 'f1', account: 'me@x.com' });
    await scout.listFeed(client, { limit: 20 });
    expect(scoutFn.mock.calls).toEqual([
      ['scout_feed_list', { limit: 20, before: 'f1', account: 'me@x.com' }],
      ['scout_feed_list', { limit: 20 }],
    ]);
  });

  it('marks only the selected feed posts using a bare ids array field', async () => {
    const { client, scoutFn } = recording(() => ({ marked: 1 }));
    await scout.markFeedRead(client, ['p1']);
    expect(scoutFn.mock.calls).toEqual([['scout_feed_mark_read', { ids: ['p1'] }]]);
  });

  it('mail thread and archived list pass their arguments through unchanged', async () => {
    const { client, scoutFn } = recording();
    await scout.mailThread(client, { account: 'me@x.com', thread_id: 't1' });
    await scout.listArchived(client, { account: 'me@x.com', pageSize: 10 });
    expect(scoutFn.mock.calls).toEqual([['scout_mail_thread', { account: 'me@x.com', thread_id: 't1' }], ['scout_list_archived', { account: 'me@x.com', pageSize: 10 }]]);
  });

  it('run item sends the host keys', async () => {
    const { client, scoutFn } = recording();
    await scout.runItem(client, { bucket_id: 'b', revision: 'r', item_id: 'i', request_id: 'q', user_approved: true });
    expect(scoutFn.mock.calls[0]).toEqual(['scout_auto_run_item', { bucket_id: 'b', revision: 'r', item_id: 'i', request_id: 'q', user_approved: true }]);
  });
});

// No other phone file may post a Scout operation behind this client's back (fixtures that only mimic the Mac are exempt).
const mobileFiles = (dir: string): string[] => readdirSync(dir).flatMap(n => {
  const p = join(dir, n);
  if (statSync(p).isDirectory()) return mobileFiles(p);
  return /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
});
describe('no other phone file posts a Scout operation', () => {
  it('only scout-client.ts names scout_/openrouter_/connectors_ operations', () => {
    const offenders = mobileFiles(resolve(__dirname, '..')).filter(f => !f.endsWith('scout-client.ts') && !/fixture/.test(f) && !f.endsWith('scout/types.ts'))
      .filter(f => /['"`](?:scout|openrouter|connectors)_[a-z0-9_]+['"`]/.test(readFileSync(f, 'utf8')));
    expect(offenders.map(f => f.slice(ROOT.length + 1))).toEqual([]);
  });
});
