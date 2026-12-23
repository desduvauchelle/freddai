// Before/after table:  node r3.mjs  (before = round-2 L-* / L-idle-*, after = A-*)
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path'; import { fileURLToPath } from 'node:url';
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');
const med = a => { const x = a.filter(v => v != null && !Number.isNaN(v)).sort((p, q) => p - q); return x.length ? +x[Math.floor(x.length / 2)].toFixed(1) : '-'; };
const load = n => existsSync(path.join(out, `${n}.json`)) ? JSON.parse(readFileSync(path.join(out, `${n}.json`), 'utf8')).runs : [];
const ribbon = r => { const sites = r.probe?.round2?.layout?.topSites ?? {}; const ms = Object.entries(sites).filter(([k]) => /CallRibbon/.test(k)).reduce((a, [, v]) => a + v.ms, 0); return ms / ((r.probe?.durationMs ?? 1) / 1000); };
const metrics = runs => { const m = (f) => med(runs.map(f)); const nm = k => m(r => (r.probe?.react?.namedExecPerSec ?? r.probe?.react?.namedPerSec)?.[k] ?? 0); const nmv = k => m(r => r.probe?.react?.namedPerSec?.[k] ?? 0);
  return { 'runs': runs.length, 'commits/s': m(r => r.probe?.react?.commitsPerSec), 'React render ms/s': m(r => r.probe?.round2?.renderMsPerSec), 'commit p50/p95 ms': `${m(r => r.probe?.round2?.commitRenderMs?.p50)}/${m(r => r.probe?.round2?.commitRenderMs?.p95)}`,
    'rAF gaps >100ms': m(r => r.probe?.frames?.over100), 'rAF gaps >50ms': m(r => r.probe?.frames?.over50), 'rAF p95/max ms': `${m(r => r.probe?.frames?.p95)}/${m(r => r.probe?.frames?.max)}`,
    'rAF time lost beyond 16.7ms (% of run)': m(r => r.probe?.round2?.busy?.rafGapSumOver20msExcess / r.probe.durationMs * 100),
    'DesktopWorkspace/s': nm('DesktopWorkspace'), 'HomeView/s': nm('HomeView'), 'ProjectTile/s': nm('ProjectTile'), 'MessageFrame/s': nm('MessageFrame'), 'MessageMarkdown/s': m(r => ((r.probe?.react?.namedExecPerSec ?? r.probe?.react?.namedPerSec)?.MessageMarkdown2 ?? 0)), 'ConversationPane/s': nm('ConversationPane'),
    'getBoundingClientRect@CallRibbon ms/s': m(ribbon), 'frames blank>10%': runs.map(r => (r.capture?.perScroller ?? []).reduce((a, s) => a + (s.framesBlankOver10pct ?? 0), 0)).join(','), 'whiteout frames': runs.map(r => r.capture?.wholeWindowWhiteoutsExcluded ?? 0).join(',') }; };
const pairs = process.argv.slice(2).length ? process.argv.slice(2).map(a => a.split(':')) : [['L-idle-call0', 'A-idle-call0'], ['L-idle-call1', 'A-idle-call1'], ['L-a', 'A-a'], ['L-b', 'A-b'], ['L-c', 'A-c'], ['L-d', 'A-d']];
for (const [bf, af] of pairs) {
  const B = metrics(load(bf)), A = metrics(load(af));
  console.log(`\n### ${bf} (before) vs ${af} (after)`); console.log('| metric | before | after |\n| --- | --- | --- |');
  for (const k of Object.keys(B)) console.log(`| ${k} | ${B[k]} | ${A[k]} |`);
}
