// Offline SCROLL-REPRO fixture: boots the real DesktopApp with a mocked Tauri layer and long synthetic content. No accounts, no provider, no mic.
// Query: ?view=home|thread &call=0|1 &msgs=N (Master Chief + long thread length) &projects=60 &levels=0 (call UI on, no mic level events)
//        &noanim=1 &noscrollwrites=1 (runtime switches, see scripts/tests/scroll-repro/probe.js) &theme=freddai
// Mock for call=1: the REAL voiceCall store/useVoiceCall/tauriCallIo run unchanged. Only the Tauri IPC layer underneath is mocked:
// invoke('voice_call_start'|...) resolve null, and the 'voice-call://state' + 'voice-call://level' Tauri EVENTS are emitted by this file (state:listening once, level at 25 Hz).
import { createRoot } from 'react-dom/client';
import { empty, type Database } from '../../src/desktop/types';
import { fixtureState } from '../../src/desktop/scout/fixture';
import '@freddai/ui/styles.css';
const q = new URLSearchParams(location.search);
const P: any = (window as any).__probe || { counters: {}, unmockedIpc: {}, ipcCounts: {}, error() {} };
localStorage.setItem('freddai.theme', q.get('theme') ?? 'freddai');
const live = q.get('scale') === 'live';
const view = q.get('view') ?? 'home', call = q.get('call') === '1', msgsN = Number(q.get('msgs') ?? (q.get('scale') === 'live' ? 1200 : 400)), projectsN = Number(q.get('projects') ?? (live ? 72 : 60));
const perProject = Number(q.get('perproject') ?? (live ? 31 : 4)), runningN = Number(q.get('running') ?? (live ? 34 : 27));
const hostPollHz = q.get('poll') === '0' ? 0 : Number(q.get('hz') ?? (live ? 1.5 : 0)); // host://changed pushes per second (0 = host silent)
const WINDOW = Number(q.get('win') ?? (live ? 360 : 40)); const now = Date.now();
let seed = 1234567;
const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = <T,>(a: T[]): T => a[Math.floor(rnd() * a.length)];
const words = 'deploy relay staging approval thread project review release credential cookie redirect session token queue pipeline schema migration webhook cache latency render viewport transcript scroll tile paint layout compositor'.split(' ');
const sentence = () => { const n = 8 + Math.floor(rnd() * 14); const s = Array.from({ length: n }, () => pick(words)).join(' '); return s[0].toUpperCase() + s.slice(1) + '.'; };
const para = (n = 3) => Array.from({ length: n }, sentence).join(' ');
const code = () => '```ts\n' + Array.from({ length: 6 + Math.floor(rnd() * 10) }, (_, i) => `  const ${pick(words)}${i} = await ${pick(words)}(${pick(words)}, { retries: ${i}, timeout: ${100 * i} });`).join('\n') + '\n```';
const table = () => '| Check | Status | Notes |\n| --- | --- | --- |\n' + Array.from({ length: 4 + Math.floor(rnd() * 4) }, () => `| ${pick(words)} ${pick(words)} | ${pick(['passed', 'failed', 'pending'])} | ${sentence()} |`).join('\n');
const list = () => Array.from({ length: 4 + Math.floor(rnd() * 5) }, () => `- **${pick(words)}**: ${sentence()}`).join('\n');
const assistantText = () => `## ${sentence().replace('.', '')}\n\n${para(3)}\n\n${list()}\n\n${code()}\n\n${rnd() > .4 ? table() + '\n\n' : ''}${para(2)} See \`${pick(words)}.ts\` for the change.\n\n1. ${sentence()}\n2. ${sentence()}\n3. ${sentence()}`;
type Msg = { id: string; role: string; text: string; at?: number };
const tool = (id: string, name: string, input: unknown, result: unknown): Msg[] => [
  { id: `${id}-u`, role: 'tool', text: JSON.stringify({ type: 'tool_use', id, name, input }) },
  { id: `${id}-r`, role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: id, content: typeof result === 'string' ? result : JSON.stringify(result) }) },
];
const makeMessages = (prefix: string, n: number): Msg[] => {
  const out: Msg[] = []; let i = 0;
  while (out.length < n) {
    const k = i++;
    out.push({ id: `${prefix}-u${k}`, role: 'user', text: `${sentence()}\n${rnd() > .5 ? sentence() : ''}`.trim() });
    const tools = 2 + Math.floor(rnd() * 4);
    for (let t = 0; t < tools; t++) {
      const id = `${prefix}-t${k}-${t}`, r = rnd();
      if (r < .35) out.push(...tool(id, 'Bash', { command: `pnpm test --filter ${pick(words)}` }, `ok ${sentence()}\n${sentence()}`));
      else if (r < .65) out.push(...tool(id, 'Read', { file_path: `/offline/${pick(words)}/${pick(words)}.ts` }, code()));
      else if (r < .85) out.push(...tool(id, 'Edit', { file_path: `/offline/${pick(words)}.ts`, old_string: sentence(), new_string: sentence() }, 'edited'));
      else out.push(...tool(id, 'mcp__freddai__freddai_start_task', { prompt: sentence() }, { thread: `th-${k % 30}`, project: `p${k % projectsN}`, title: sentence().slice(0, 40) }));
    }
    out.push({ id: `${prefix}-a${k}`, role: 'assistant', text: assistantText() });
  }
  return out.slice(0, n);
};
const mkThread = (id: string, project: string, title: string, status: string, ago: number, messages: Msg[], extra: Record<string, unknown> = {}) => ({
  id, project, account: 'fixture-agent', title, status, updated: now - ago, provider_id: 'offline', pending: null, error: null, messages,
  summary: { message_count: messages.length, user_message_count: messages.filter(m => m.role === 'user').length, first_user_text: messages[0]?.text ?? 'Start', last_assistant_text: 'Done.', last_message_at: now - ago }, ...extra,
});
const mcAll = makeMessages('mc', msgsN), longAll = makeMessages('lg', msgsN);
const full = new Map<string, Msg[]>([['mc-thread', mcAll], ['long-thread', longAll]]);
const sessions: any[] = [mkThread('mc-thread', 'mc', 'Master Chief', 'done', 30000, mcAll), mkThread('long-thread', 'p0', 'Long thread: migrate the compositor pipeline', 'done', 40000, longAll)];
let runningLeft = runningN;
for (let p = 0; p < projectsN; p++) for (let t = 0; t < perProject; t++) {
  const running = runningLeft > 0 && rnd() < (runningN / (projectsN * perProject)) * 1.15; if (running) runningLeft--;
  sessions.push(mkThread(`s-${p}-${t}`, `p${p}`, `${sentence().slice(0, 44)}`, running ? 'running' : 'done', (p * perProject + t + 3) * 90000, [], running ? { tasks: [{ id: `bg-${p}-${t}`, description: 'Background agent', status: 'running' }] } : {}));
}
let hostRevision = 1;
const changedAt = new Map<string, number>();
const scoped = (open: string[]) => sessions.map(s => {
  if (!open.includes(s.id) || !full.has(s.id)) return { ...s, messages: s.messages.length && !full.has(s.id) ? s.messages : [], transcriptLoaded: false };
  const all = full.get(s.id)!, win = all.slice(-WINDOW);
  return { ...s, messages: win, transcriptLoaded: true, historyBefore: all.length > WINDOW ? win[0].id : null };
});
const db: Database = { ...empty, accounts: [{ id: 'fixture-agent', name: 'Offline fixture', provider: 'claude', color: '#777' }],
  projects: [
    ...Array.from({ length: projectsN }, (_, p) => ({ id: `p${p}`, name: `Project ${p + 1} ${pick(words)}`, path: `/offline/p${p}`, color: '#567', policy: 'fixed', account: 'fixture-agent', last: null })),
    { id: 'mc', name: 'Master Chief', path: '/offline/mc', color: '#675', policy: 'fixed', account: 'fixture-agent', last: null, kind: 'commander' },
  ] as Database['projects'],
  sessions: [], preferences: { ...empty.preferences, last_selected: 'fixture-agent' } };

// ---- mocked Tauri layer (events + invoke) ----
let callback = 0;
const handlers = new Map<number, (event: unknown) => void>();
const listeners = new Map<number, { event: string; handler: number }>();
const emit = (event: string, payload: unknown) => { P.tl?.('emit', event); for (const l of listeners.values()) if (l.event === event) handlers.get(l.handler)?.({ event, payload }); };
const project = { id: 'mc', name: 'Master Chief', path: '/offline/mc', objective: null, account: null, model: null };
(window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
Object.assign(window, { isTauri: true, __TAURI_INTERNALS__: {
  metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
  transformCallback: (fn: (event: unknown) => void) => { handlers.set(++callback, fn); return callback; },
  unregisterCallback: (id: number) => handlers.delete(id),
  invoke: async (command: string, args: Record<string, any> = {}) => { const r = await handleInvoke(command, args); P.tl?.('ipc-done', command); return r; },
} });
const cmdChurn = q.get('cmdchurn') === '1';
const hang = new Set((q.get('hang') ?? '').split(',').filter(Boolean)); // ablation switch: these commands never answer
async function handleInvoke(command: string, args: Record<string, any>): Promise<any> {
  { const log = ((window as any).__invokeLog ??= []) as any[]; if (log.length < 4000 && !/^(perf_probe|plugin:event)/.test(command)) log.push({ t: Math.round(performance.now()), c: command, a: JSON.stringify(args ?? {}).slice(0, 160) }); }
  if (hang.has(command) && (P.ipcCounts[command] || 0) >= 1) return new Promise(() => {}); // first answer is real (the app needs it to boot); every later poll never answers
  {
    P.ipcCounts[command] = (P.ipcCounts[command] || 0) + 1; P.tl?.('ipc', command);
    switch (command) {
      case 'snapshot_since': {
        const open: string[] = args.openThreads ?? [], loaded: string[] = args.loadedThreads ?? [];
        const rest = JSON.parse(JSON.stringify(db)); delete rest.sessions; // fresh objects per reply, like a real IPC decode
        if (!args.revision || args.hostId !== 'offline-fixture') return { ...rest, sessions: JSON.parse(JSON.stringify(scoped(open))), revision: hostRevision, full: true, hostId: 'offline-fixture' };
        const need = new Set<string>([...open.filter(id => !loaded.includes(id)), ...[...changedAt].filter(([, r]) => r > args.revision).map(([id]) => id)]);
        if (args.revision === hostRevision && !need.size) return { unchanged: true, revision: hostRevision, hostId: 'offline-fixture' };
        const bodies = scoped(open).filter(x => need.has(x.id));
        return { ...rest, revision: hostRevision, hostId: 'offline-fixture', sessionIds: sessions.map(x => x.id), sessions: JSON.parse(JSON.stringify(bodies)) };
      }
      case 'commander_state': return { project, thread_id: 'mc-thread', status: { needs_you: 7, running: cmdChurn ? (P.ipcCounts[command] % 5) : 0, done_today: 5 } }; // cmdchurn=1: every poll carries changed data (attribution runs)
      case 'thread_history': {
        P.counters.threadHistory = (P.counters.threadHistory || 0) + 1;
        const all = full.get(args.thread); if (!all) return null;
        const end = all.findIndex(m => m.id === args.before);
        if (end < 0) return { messages: [], before: null };
        const start = Math.max(0, end - WINDOW);
        return { messages: all.slice(start, end), before: start > 0 ? all[start].id : null };
      }
      case 'thread_message': return { found: false };
      case 'scout_sources_read': if (inboxN > 0) return { exists: true, content: JSON.stringify({ version: 1, harnesses: [] }) }; return null;
      case 'scout_auto_state': if (inboxN > 0) return { buckets: scoutBase.buckets.buckets.map(b => ({ bucket_id: b.id, name: b.name, mode: 'draft', revision: null, current_revision: `rev-${b.id}-1`, enforcement: null, paused: false, warnings: [], account: null, project: null, open_issues: 0, pending_proposals: 0 })) }; return null;
      case 'scout_sync_now': if (inboxN > 0) return { syncedAt: Date.now(), sources: [], matched: 0, proposed: 0, errors: [] }; return null;
      case 'connectors_status': if (inboxN > 0) return { services: [] }; return null;
      case 'scout_notify_pending': if (inboxN > 0) return { records: [] }; return null;
      case 'scout_notes_list': if (inboxN > 0) return { notes: [] }; return null;
      case 'scout_feed_list': if (inboxN > 0) return { entries: [] }; return null;
      case 'scout_auto_muted_senders': if (inboxN > 0) return []; return null;
      case 'scout_import_status': if (inboxN > 0) return { scout_app_found: false, scout_app_path: '', files: [], already_imported: true }; return null;
      case 'scout_file_write': if (inboxN > 0) return { bytes: String(args.content ?? '').length }; return null;
      case 'scout_file_read': if (inboxN > 0) return (window as any).__scoutFile(args.name); P.unmockedIpc[command] = (P.unmockedIpc[command] || 0) + 1; return null; // inbox=0: as in rounds 1-2 (Scout has no data)
      case 'commander_todos': case 'commander_proposals': case 'list_slash_commands': case 'list_project_files': case 'commander_notes': case 'commander_memory': case 'commander_procedures': return [];
      case 'commander_profile': return { name: 'Master Chief', soul: '', user: '', prompt_preview: '', revisions: [] };
      case 'commander_settings_get': return { autonomy: { mode: 'propose', maxConcurrent: 2, dailyStartCap: 5, allowedProjectIds: [] }, heartbeat: { enabled: false, intervalMinutes: 60, activeStart: '08:00', activeEnd: '20:00' } };
      case 'updater_state': return { state: 'idle' };
      case 'voice_status': return { ready: true };
      case 'voice_call_start': case 'voice_call_stop': case 'voice_call_set_listening': case 'voice_speak': case 'voice_stop_speaking': case 'voice_log': return null;
      case 'day_summary': return { date: args.date, summary: null, running: false, threads: 0 };
      case 'plugin:event|listen': listeners.set(++callback, { event: args.event, handler: args.handler }); return callback;
      case 'plugin:event|unlisten': listeners.delete(args.eventId); return;
      case 'whatsapp_control': return { error: null, connected: false };
      case 'scout_auto_proposals': return { proposals: [] };
      case 'vanity_stats': return { days: args.dayStarts.slice(1).map(() => ({ threads_started: 0, owner_messages: 0, owner_words: 0, turns_completed: 0, project_ids: [] })), hours_today: args.hourStarts.slice(1).map(() => 0), undated_threads: 0, undated_owner_messages: 0, inferred_threads: 0, inferred_messages: 0 };
      case 'call_focus_current': return { state: 'none', reason: 'home', surface: 'mac-main' };
      case 'call_focus_report': return;
      default:
        // Unknown command: answer null like the other fixtures, but record it so the report lists every unmocked IPC.
        P.unmockedIpc[command] = (P.unmockedIpc[command] || 0) + 1;
        return null;
    }
  }
}


// ---- Scout parked-inbox mock: scout_file_read serves the app's own sample ScoutState (fixtureState) multiplied to `inbox=N` open items; `grow=K` adds K new ids every 2 s ----
const inboxN = Number(q.get('inbox') ?? 0), growPerTick = Number(q.get('grow') ?? 0);
const scoutBase = fixtureState();
const tpl = scoutBase.items.items.filter(i => i.status !== 'handled' && i.status !== 'done' && i.status !== 'ignored');
let scoutExtra = 0;
const churn = q.get('churn') === '1';
const makeInboxItems = (n: number, off = 0) => Array.from({ length: n }, (_, i) => { const t = tpl[i % tpl.length]; return { ...t, id: `inb-${off + i}`, title: `${t.title} #${i}`, receivedAt: Math.max(scoutBase.checks.checks.at(-1)!.since + 1000, scoutBase.checks.checks.at(-1)!.startedAt - i * 1000) }; });
(window as any).__scoutFile = (name: string) => {
  const file: any = name === 'scout-inbox.json' ? { ...scoutBase.items, items: [...scoutBase.items.items.filter(i => !tpl.includes(i)), ...(churn ? makeInboxItems(inboxN, scoutExtra) : makeInboxItems(inboxN + scoutExtra))] }
    : name === 'scout-buckets.json' ? scoutBase.buckets : name === 'scout-checks.json' ? scoutBase.checks : null;
  return file ? { exists: true, content: JSON.stringify(file) } : { exists: false, content: null };
};
if (inboxN > 0 && growPerTick > 0) {
  setInterval(() => { scoutExtra += growPerTick; }, 2000);
  // Harness time-warp (runtime only): ScoutApp's 2-minute background sync interval (inflow/sync.ts SYNC_INTERVAL_MS) fires every `syncms` instead, so growth is picked up within a short run.
  const realSetInterval = window.setInterval.bind(window); const syncMs = Number(q.get('syncms') ?? 5000);
  window.setInterval = ((cb: any, ms?: number, ...r: any[]) => realSetInterval(cb, ms === 120000 ? syncMs : ms, ...r)) as typeof window.setInterval;
}

// ---- host API for the functional-sanity script (drives the mocked host, exactly like a push) ----
const bump = (ids: string[] = []) => { hostRevision++; for (const id of ids) changedAt.set(id, hostRevision); emit('host://changed', { revision: hostRevision }); };
(window as any).__host = {
  push: () => bump(),
  renameProject: (id: string, name: string) => { const pr = db.projects.find(x => x.id === id)!; pr.name = name; bump(); },
  setThread: (id: string, title: string, status?: string) => { const x = sessions.find(t => t.id === id)!; x.title = title; if (status) x.status = status; x.updated = Date.now(); bump([id]); },
  appendMessage: (thread: string, role: string, text: string) => { const arr = full.get(thread)!; const id = `${thread}-live${arr.length}`; arr.push({ id, role, text }); const x = sessions.find(t => t.id === thread)!; x.summary.message_count++; x.updated = Date.now(); bump([thread]); return id; },
  streamAppend: (thread: string, text: string) => { const arr = full.get(thread)!; arr[arr.length - 1].text += text; sessions.find(t => t.id === thread)!.updated = Date.now(); bump([thread]); },
  emitLevel: (level: number) => emit('voice-call://level', { level }),
  emit,
};
const { DesktopApp } = await import('../../src/desktop/DesktopApp');
createRoot(document.getElementById('root')!).render(<DesktopApp />);
const until = async (fn: () => HTMLElement | null, ms = 20000) => { const t0 = performance.now(); for (;;) { const el = fn(); if (el) return el; if (performance.now() - t0 > ms) return null; await new Promise(r => setTimeout(r, 100)); } };
const byLabel = (label: string) => () => document.querySelector<HTMLElement>(`button[aria-label="${label}"]`);
(async () => {
  const w = window as any;
  w.__fixture = { stage: 'booting', view, call, msgsN, projectsN, errors: [] as string[] };
  const fail = (m: string) => { w.__fixture.errors.push(m); P.error('fixture', m); w.__fixtureReady = 'failed'; };
  if (!await until(() => document.querySelector('.app-titlebar'))) return fail('app-titlebar never appeared');
  if (call) {
    const btn = await until(byLabel('Call Master Chief'));
    if (!btn) return fail('"Call Master Chief" button not found');
    btn.click();
    // The call is app-wide state; from here the real controller listens to the mocked Tauri events.
    if (!await until(() => document.querySelector('button[aria-label="End call"]'))) return fail('call did not become active (no End call button)');
    emit('voice-call://state', { state: 'listening' });
    if (q.get('levels') !== '0') {
      let phase = 0;
      setInterval(() => { phase += 0.35; emit('voice-call://level', { level: Math.max(0, 0.35 + 0.3 * Math.sin(phase) + 0.2 * Math.sin(phase * 2.7)) }); }, 40); // 25 Hz
    }
  }
  if (view === 'thread') {
    // Open the long thread the way a user does: click its row on Home.
    const row = await until(() => document.querySelector<HTMLElement>('button.studio-row-open[title^="Long thread: migrate"], button.home-recent-open[title^="Long thread: migrate"]'));
    if (!row) return fail('long thread row not found on Home');
    row.click();
    // The thread view is a sheet over Home; it is open once the sheet's own transcript holds messages. The call (workspace state) keeps running under it.
    if (!await until(() => document.querySelectorAll('.thread-sheet-body .chat-transcript article').length > 5 ? document.body : null, 15000)) return fail('thread sheet did not open');
  }
  await new Promise(r => setTimeout(r, 2500));
  if (hostPollHz > 0) {
    // The live host pushed `host://changed` ~1.5/s; most replies carried 0-1 changed sessions. Two of three pushes touch one session, the third none.
    let n = 0;
    setInterval(() => {
      n++; hostRevision++;
      if (n % 3) { const s = sessions[2 + Math.floor(rnd() * (sessions.length - 2))]; s.updated = Date.now(); if (n % 9 === 1) s.status = s.status === 'running' ? 'done' : 'running'; changedAt.set(s.id, hostRevision); }
      emit('host://changed', { revision: hostRevision });
    }, 1000 / hostPollHz);
  }
  if (inboxN > 0) {
    // Park Scout on its inflow inbox the way the live app was: open Intake (mounts InflowInbox), then close Intake; the pane stays mounted behind Home.
    const intake = await until(byLabel('Intake') ?? (() => null), 5000) ?? [...document.querySelectorAll<HTMLElement>('button')].find(b => /Intake/.test(b.textContent ?? '')) ?? null;
    if (!intake) return fail('Intake button not found');
    intake.click();
    if (!await until(() => document.querySelector('.inb-check'), 30000)) return fail(`InflowInbox never mounted (no .inb-check). scout files read: ${JSON.stringify(P.ipcCounts['scout_file_read'])}`);
    await new Promise(r => setTimeout(r, 1500));
    const close = [...document.querySelectorAll<HTMLElement>('button')].find(b => /Close intake/.test(b.textContent ?? '') || b.getAttribute('aria-label') === 'Close intake');
    if (!close) return fail('Close intake button not found');
    close.click();
    await new Promise(r => setTimeout(r, 1500));
    w.__fixture.inboxParked = { inbCheck: document.querySelectorAll('.inb-check').length, visibleHome: !!document.querySelector('.studio-right') };
  }
  if (q.get('officepause') === '1') window.dispatchEvent(new Event('blur')); // useCampus.ts onBlur -> stop(): runtime-only way to pause the office7 canvas loop
  w.__fixture.stage = 'ready';
  w.__fixtureReady = true;
})();
