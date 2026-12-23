// Long-gap attribution across runs:  node gaps.mjs name1 name2 ...
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path'; import { fileURLToPath } from 'node:url';
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');
const med = a => { const x = a.filter(v => v != null).sort((p, q) => p - q); return x.length ? +x[Math.floor(x.length / 2)].toFixed(0) : '-'; };
console.log('| variant | long gaps >100ms (all runs) | median gap ms | coincide with React commit (median overlap ms) | raf callback | MO/RO | timer | forced layout read>2ms | <50% of gap explained by JS | primary cause (>=30% of gap): commit / other / none |');
console.log('|' + ' --- |'.repeat(10));
for (const n of process.argv.slice(2)) {
  const f = path.join(out, `${n}.json`); if (!existsSync(f)) continue;
  const gaps = JSON.parse(readFileSync(f, 'utf8')).runs.flatMap(r => r.probe?.round2?.gaps ?? []);
  const N = gaps.length, c = k => gaps.filter(g => (g.kinds[k] ?? 0) >= 1), pr = g => Object.entries(g.kinds).sort((a, b) => b[1] - a[1])[0];
  const prim = gaps.map(g => { const e = pr(g); return e && e[1] >= 0.3 * g.gapMs ? e[0] : 'none'; });
  const cell = k => `${c(k).length}/${N} (${med(c(k).map(g => g.kinds[k]))})`;
  console.log(`| ${n} | ${N} | ${med(gaps.map(g => g.gapMs))} | ${cell('commit')} | ${cell('raf-cb')} | ${gaps.filter(g => (g.kinds.mo ?? 0) + (g.kinds.ro ?? 0) >= 1).length}/${N} | ${cell('timer')} | ${cell('layout')} | ${gaps.filter(g => g.explainedMs < 0.5 * g.gapMs).length}/${N} | ${prim.filter(x => x === 'commit').length} / ${prim.filter(x => x !== 'commit' && x !== 'none').length} / ${prim.filter(x => x === 'none').length} |`);
}
