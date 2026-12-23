// Round-2 summary of out/<name>.json files:  node r2.mjs name1 name2 ...   (prints markdown tables)
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path'; import { fileURLToPath } from 'node:url';
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');
const med = a => { const x = a.filter(v => v != null && !Number.isNaN(v)).sort((p, q) => p - q); return x.length ? +x[Math.floor(x.length / 2)].toFixed(1) : '-'; };
const names = process.argv.slice(2);
const rows = [];
for (const n of names) {
  const f = path.join(out, `${n}.json`); if (!existsSync(f)) continue;
  const runs = JSON.parse(readFileSync(f, 'utf8')).runs;
  const g = r => r.probe?.round2, ps = r => r.capture?.perScroller ?? [];
  const sumC = k => runs.reduce((a, r) => a + (g(r)?.gapSummary?.coincide?.[k] ?? 0), 0);
  rows.push(`| ${n} | ${runs.length} | ${runs.map(r => (r.page?.errors?.length ?? 0) + (r.runnerError ? 1 : 0)).join(',')} | ${runs.map(r => r.probe?.frames?.p95).join(',')} | ${runs.map(r => g(r)?.gapSummary?.count).join(',')} | ${sumC('commit')} / ${sumC('timer')} / ${sumC('raf-cb')} / ${sumC('mo')} / ${sumC('ro')} / ${sumC('layout')} | ${runs.map(r => g(r)?.gapSummary?.unattributed).join(',')} | ${runs.map(r => g(r)?.gapSummary?.medianExplainedFraction).join(',')} | ${runs.map(r => r.probe?.react?.commitsPerSec).join(',')} | ${runs.map(r => g(r)?.renderMsPerSec).join(',')} | ${med(runs.map(r => g(r)?.commitRenderMs?.p50))} / ${med(runs.map(r => g(r)?.commitRenderMs?.p95))} | ${runs.map(r => ps(r).reduce((a, s) => a + (s.framesBlankOver10pct ?? 0), 0)).join(',')} | ${runs.map(r => r.capture?.wholeWindowWhiteoutsExcluded ?? '-').join(',')} | ${runs.map(r => r.probe?.domElements).join(',')} | ${runs.map(r => g(r)?.busy?.rafGapSumOver50ms).join(',')} |`);
}
console.log('| variant | runs | errs | rAF p95 | long gaps >100ms | gaps overlapping: commit/timer/raf-cb/MO/RO/layout (sum) | gaps <50% explained by JS | median % of gap explained | commits/s | React render ms/s | commit render ms p50/p95 | frames blank>10% | whiteout frames | DOM | rAF-gap ms sum >50 |');
console.log('|' + ' --- |'.repeat(15)); console.log(rows.join('\n'));
