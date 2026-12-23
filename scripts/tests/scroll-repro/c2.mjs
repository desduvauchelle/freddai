import { readFileSync, existsSync } from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out'); const N = process.argv[2] || 'C2';
const med = a => { const x = a.filter(v => v != null && !Number.isNaN(v)).sort((p, q) => p - q); return x.length ? +x[Math.floor(x.length / 2)].toFixed(1) : '-'; };
console.log('| variant | InflowInbox/s | InboxRow/s | CheckCell/s | scout attr mutations/s | React render ms/s | commits/s | gaps>100 | gaps>50 | errors |\n|' + ' --- |'.repeat(10));
for (const inb of [2500, 300]) for (const mode of ['idle', 'scroll']) for (const call of [0, 1]) {
  const f = path.join(out, `${N}-${inb}-${mode}-call${call}.json`); if (!existsSync(f)) continue; const rs = JSON.parse(readFileSync(f, 'utf8')).runs;
  const ex = (r, k) => (r.probe.react.namedExecPerSec ?? {})[k] ?? 0, s = r => r.probe.durationMs / 1000;
  console.log(`| ${inb} ${mode} call${call} (n=${rs.length}) | ${med(rs.map(r => ex(r, 'InflowInbox')))} | ${med(rs.map(r => ex(r, 'InboxRow')))} | ${med(rs.map(r => ex(r, 'CheckCell')))} | ${med(rs.map(r => (r.probe.mutations.scoutAttr ?? 0) / s(r)))} | ${med(rs.map(r => r.probe.round2.renderMsPerSec))} | ${med(rs.map(r => r.probe.react.commitsPerSec))} | ${rs.map(r => r.probe.frames.over100).join(',')} | ${rs.map(r => r.probe.frames.over50).join(',')} | ${rs.reduce((a, r) => a + (r.page?.errors?.length ?? 0), 0)} |`);
}
