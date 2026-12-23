// Baseline table: node b.mjs B2 [B3]   (medians over the runs of each variant; two names = side by side)
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path'; import { fileURLToPath } from 'node:url';
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');
const med = a => { const x = a.filter(v => v != null && !Number.isNaN(v)).sort((p, q) => p - q); return x.length ? +x[Math.floor(x.length / 2)].toFixed(1) : '-'; };
const load = n => existsSync(path.join(out, `${n}.json`)) ? JSON.parse(readFileSync(path.join(out, `${n}.json`), 'utf8')).runs : [];
const V = [['idle-call0', 'Idle Home call 0'], ['idle-call1', 'Idle Home call 1'], ['a', 'Scroll Home call 0'], ['b', 'Scroll Home call 1'], ['c', 'Scroll thread call 0'], ['d', 'Scroll thread call 1']];
const M = [
  ['runs', rs => rs.length], ['errors (all runs)', rs => rs.reduce((a, r) => a + (r.page?.errors?.length ?? 0) + (r.runnerError ? 1 : 0), 0)],
  ['capture fps', rs => med(rs.map(r => r.capture?.capturedFps))],
  ['commits/s', rs => med(rs.map(r => r.probe?.react?.commitsPerSec))], ['React render ms/s', rs => med(rs.map(r => r.probe?.round2?.renderMsPerSec))],
  ['commit render p50/p95 ms', rs => `${med(rs.map(r => r.probe?.round2?.commitRenderMs?.p50))}/${med(rs.map(r => r.probe?.round2?.commitRenderMs?.p95))}`],
  ['DesktopWorkspace exec/s', rs => med(rs.map(r => (r.probe?.react?.namedExecPerSec ?? {}).DesktopWorkspace ?? 0))],
  ['rAF gaps >50ms', rs => med(rs.map(r => r.probe?.frames?.over50))], ['rAF gaps >100ms', rs => med(rs.map(r => r.probe?.frames?.over100))],
  ['rAF p95/max ms', rs => `${med(rs.map(r => r.probe?.frames?.p95))}/${med(rs.map(r => r.probe?.frames?.max))}`],
  ['time lost beyond 16.7ms (% of run)', rs => med(rs.map(r => r.probe?.round2?.busy?.rafGapSumOver20msExcess / r.probe.durationMs * 100))],
  ['stalls >40ms (msg-channel)', rs => med(rs.map(r => r.probe?.stalls?.count))],
  ['layout reads ms/s', rs => med(rs.map(r => r.probe?.round2?.layout?.totalMs / (r.probe.durationMs / 1000)))],
  ['Office7 rAF ms/s', rs => med(rs.map(r => Object.entries(r.probe?.rafBySite ?? {}).filter(([k]) => /useCampus/.test(k)).reduce((a, [, v]) => a + v.msPerSec, 0)))],
  ['frames blank>10%', rs => rs.map(r => (r.capture?.perScroller ?? []).reduce((a, s) => a + (s.framesBlankOver10pct ?? 0), 0)).join(',')],
  ['DOM elements', rs => med(rs.map(r => r.probe?.domElements))],
];
const names = process.argv.slice(2);
for (const name of names) {
  console.log(`\n### ${name}`);
  console.log('| metric | ' + V.map(v => v[1]).join(' | ') + ' |\n|' + ' --- |'.repeat(V.length + 1));
  for (const [label, fn] of M) console.log(`| ${label} | ` + V.map(([k]) => { const rs = load(`${name}-${k}`); return rs.length ? fn(rs) : '-'; }).join(' | ') + ' |');
}
