#!/usr/bin/env node
// Runs scroll-repro variants N times each against YOUR OWN Vite dev server for apps/native (never port 1420) and tabulates.
//   node run.mjs --base http://127.0.0.1:14731 --runs 3 --variants a,b,c,d,e,f
//   node run.mjs --base ... --runs 1 --name b-nolevels --query "view=home&call=1&levels=0" --scrollers ".studio-chief-thread .chat-transcript,.studio-right"
//   node run.mjs --table            (re-print the table from out/*.json)
// Start the server first:  (cd apps/native && ./node_modules/.bin/vite --port 14731 --host 127.0.0.1 --strictPort)   -- stop it when done.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'out');
mkdirSync(path.join(out, 'png'), { recursive: true });
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i < 0 ? d : (process.argv[i + 1]?.startsWith('--') || i + 1 >= process.argv.length ? true : process.argv[i + 1]); };
const HOME_SC = '.studio-chief-thread .chat-transcript,.studio-right', THREAD_SC = '.thread-sheet-body .chat-transcript';
const VARIANTS = {
  a: { desc: 'Home, call=0', query: 'view=home&call=0&msgs=400', scrollers: HOME_SC },
  b: { desc: 'Home, call=1', query: 'view=home&call=1&msgs=400', scrollers: HOME_SC },
  c: { desc: 'Thread, call=0', query: 'view=thread&call=0&msgs=400', scrollers: THREAD_SC },
  d: { desc: 'Thread, call=1', query: 'view=thread&call=1&msgs=400', scrollers: THREAD_SC },
  e: { desc: 'Home, call=1, msgs=50', query: 'view=home&call=1&msgs=50', scrollers: HOME_SC },
  f: { desc: 'Home, call=0, msgs=1200', query: 'view=home&call=0&msgs=1200', scrollers: HOME_SC },
};
const base = arg('base', 'http://127.0.0.1:14731');
if (/:1420(\/|$)/.test(base)) { console.error('refusing to use port 1420 (not ours)'); process.exit(2); }
const bin = path.join(out, 'scroll-runner');
const src = path.join(here, 'ScrollRunner.swift');
function build() {
  if (existsSync(bin) && statSync(bin).mtimeMs > statSync(src).mtimeMs) return;
  console.log('compiling ScrollRunner.swift ...');
  execFileSync('swiftc', ['-O', '-swift-version', '5', src, '-o', bin], { stdio: 'inherit' });
}
const median = a => { const s = a.filter(x => x != null).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const f = (x, d = 1) => x == null ? '-' : (typeof x === 'number' ? +x.toFixed(d) : x);
function summarise(name) {
  const runs = JSON.parse(readFileSync(path.join(out, `${name}.json`), 'utf8')).runs;
  const rows = runs.map(r => {
    const p = r.probe ?? {}, cap = r.capture ?? {}, per = cap.perScroller ?? [], rc = p.react?.namedPerSec ?? {};
    return {
      err: (r.runnerError ? 1 : 0) + (r.page?.errors?.length ?? 0),
      p95: p.frames?.p95, max: p.frames?.max, o50: p.frames?.over50, o100: p.frames?.over100, stalls: p.stalls?.count,
      maxBlank: Math.max(0, ...per.map(s => s.maxBlank ?? 0)), blank10: per.reduce((a, s) => a + (s.framesBlankOver10pct ?? 0), 0),
      whiteouts: cap.wholeWindowWhiteoutsExcluded, transient: (r.worstFrameVerification ?? []).filter(v => /TRANSIENT/.test(v.classification)).length,
      commits: p.react?.commitsPerSec, ws: rc.DesktopWorkspace, home: rc.HomeView, studio: rc.StudioHome, conv: rc.ConversationPane, tt: rc.ThreadTranscript, tile: rc.ProjectTile,
      writes: p.scrollWrites?.total, dom: p.domElements, hist: p.threadHistoryCalls, anims: p.animations?.atEnd, travel: Object.values(p.scrollers ?? {}).map(s => Math.round(s.travel)).join('/'),
    };
  });
  return { name, rows };
}
function table(names) {
  const lines = ['| variant | runs | errs | rAF p95 / max ms | >50ms / >100ms | stalls>40ms | max blank | frames blank>10% | whiteouts excl. | transient-verified | commits/s | DesktopWorkspace/s | HomeView/s | StudioHome/s | ConversationPane/s | ThreadTranscript/s | ProjectTile/s | scrollTop writes | DOM | loadOlder | anims | scroll travel px |', '|' + ' --- |'.repeat(22)];
  for (const n of names) {
    if (!existsSync(path.join(out, `${n}.json`))) continue;
    const { rows } = summarise(n); const m = k => median(rows.map(r => r[k])), all = k => rows.map(r => f(r[k], 0)).join(',');
    lines.push(`| ${n} | ${rows.length} | ${rows.map(r => r.err).join(',')} | ${f(m('p95'))} / ${f(Math.max(...rows.map(r => r.max ?? 0)))} | ${all('o50')} / ${all('o100')} | ${all('stalls')} | ${rows.map(r => f(r.maxBlank, 2)).join(',')} | ${all('blank10')} | ${all('whiteouts')} | ${all('transient')} | ${f(m('commits'))} | ${f(m('ws'))} | ${f(m('home'))} | ${f(m('studio'))} | ${f(m('conv'))} | ${f(m('tt'))} | ${f(m('tile'))} | ${all('writes')} | ${f(m('dom'), 0)} | ${all('hist')} | ${f(m('anims'), 0)} | ${rows[0]?.travel} |`);
  }
  return lines.join('\n');
}
if (arg('table', false)) {
  const names = readdirSync(out).filter(x => x.endsWith('.json') && !/-r\d+\.json$/.test(x) && !/^t\d/.test(x)).map(x => x.replace('.json', ''));
  console.log(table(names)); process.exit(0);
}
build();
const runsN = Number(arg('runs', 3));
const picks = arg('name', false) ? [[arg('name'), { desc: arg('name'), query: arg('query'), scrollers: arg('scrollers', HOME_SC) }]] : String(arg('variants', 'a,b,c,d,e,f')).split(',').map(k => [k, VARIANTS[k]]);
const flicks = String(arg('flicks', 5)), noCapture = arg('no-capture', false);
for (const [name, v] of picks) {
  if (!v) { console.error('unknown variant', name); process.exit(2); }
  const results = [];
  for (let i = 1; i <= runsN; i++) {
    const url = `${base}/@fs${here}/fixture.html?${v.query}`;
    const file = path.join(out, `${name}-r${i}.json`);
    const args = ['--url', url, '--out', file, '--png-dir', path.join(out, 'png'), '--tag', `${name}-r${i}`, '--scrollers', v.scrollers, '--flicks', flicks, ...(noCapture ? ['--no-capture'] : []), ...(arg('idle', false) ? ['--idle', String(arg('idle'))] : []), ...(arg('snap', false) ? ['--snap'] : []), ...(arg('capture-interval-ms', false) ? ['--capture-interval-ms', String(arg('capture-interval-ms'))] : [])];
    console.log(`\n== ${name} run ${i}/${runsN}: ${v.desc}  (${v.query})`);
    const r = spawnSync(bin, args, { stdio: ['ignore', 'inherit', 'inherit'], timeout: 240000 });
    if (existsSync(file)) { const j = JSON.parse(readFileSync(file, 'utf8')); j.exit = r.status; results.push(j); } else console.error(`run produced no output (exit ${r.status})`);
  }
  writeFileSync(path.join(out, `${name}.json`), JSON.stringify({ variant: name, ...v, runs: results }, null, 1));
  // ERRORS FIRST
  for (const [i, r] of results.entries()) {
    const errs = [...(r.runnerError ? [`runner: ${r.runnerError}`] : []), ...(r.page?.errors ?? []).map(e => `${e.kind}: ${e.detail}`)];
    if (errs.length) console.log(`ERRORS ${name} r${i + 1}:\n  ` + errs.join('\n  ')); else console.log(`errors ${name} r${i + 1}: none`);
    const um = Object.keys(r.page?.unmockedIpc ?? {}); if (i === 0 && um.length) console.log(`  (unmocked IPC answered null: ${um.join(', ')})`);
  }
}
console.log('\n' + table(picks.map(p => p[0])));
