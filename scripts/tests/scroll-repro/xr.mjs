// Report on attribution JSON written by the runner (out/<name>-r*.json -> probe.x).   node xr.mjs <variant-name> <section> [run]
//   sections: layout | listeners | raf | timers | react | ids | office | pix | census
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { resolveKey } from './srcmap.mjs';
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');
const [name, section, runArg] = process.argv.slice(2);
const runs = JSON.parse(readFileSync(path.join(out, `${name}.json`), 'utf8')).runs;
const r = runs[(Number(runArg) || 1) - 1]; const x = r.probe.x, secs = r.probe.durationMs / 1000, nframes = r.probe.frames.n;
const mapAgg = async (o, perSec = true) => { const rows = []; for (const [k, v] of Object.entries(o || {})) rows.push([await resolveKey(k), v]); rows.sort((a, b) => b[1].ms - a[1].ms); return rows.slice(0, 25).map(([k, v]) => `${v.ms.toFixed(1)} ms (${(v.ms / secs).toFixed(1)} ms/s) | ${v.n} calls (${(v.n / secs).toFixed(1)}/s, ${(v.n / nframes).toFixed(2)}/frame) | ${k}`); };
console.log(`# ${name} run ${runArg || 1}: ${secs.toFixed(1)} s, ${nframes} rAF frames; errors=${r.page?.errors?.length ?? 0}`);
if (section === 'layout') { console.log('byApi', JSON.stringify(x.layout.byApi)); console.log((await mapAgg(x.layout.bySite)).join('\n')); console.log('scrollTop writes:'); console.log((await mapAgg(x.layout.scrollTopWrites)).join('\n')); }
else if (section === 'listeners') console.log((await mapAgg(x.listeners)).join('\n'));
else if (section === 'raf') console.log((await mapAgg(x.raf)).join('\n'));
else if (section === 'timers') console.log((await mapAgg(x.timers)).join('\n'));
else if (section === 'react') {
  for (const [cls, C] of Object.entries(x.react.classes)) {
    console.log(`\n## ${cls}: ${C.commits} commits (${(C.commits / secs).toFixed(2)}/s), root render avg ${C.rootMsAvg} ms, ${C.executedAvg} components executed/commit`);
    for (const [n, v] of Object.entries(C.why).slice(0, 28)) console.log(`${n}: ${v.perCommit}/commit (visited ${v.visitedPerCommit ?? '-'}), self ${v.selfMs} ms total | props ${JSON.stringify(v.props)} hooks ${JSON.stringify(v.hooks)} ctx ${JSON.stringify(v.ctx)} parentOnly=${v.parentOnly} mount=${v.mount}${v.deps ? ' deps ' + JSON.stringify(v.deps) : ''}`);
    if (x.react.radix[cls]) console.log('radix:', JSON.stringify(x.react.radix[cls]));
  }
  if (process.argv[5] === 'examples') for (const [n, e] of Object.entries(x.react.examples)) console.log(n, '\n  ' + e.join('\n  '));
}
else if (section === 'ids') for (const [cls, a] of Object.entries(x.react.ids)) { console.log(`## ${cls}: ${a.length} snapshots with new db`); for (const rec of a.slice(0, 6)) console.log(JSON.stringify(rec)); }
else if (section === 'office') console.log(JSON.stringify({ office: x.office, pix: x.pix }, null, 1));
else if (section === 'census') console.log(JSON.stringify({ canvases: x.canvases, inf: x.infiniteAnimations, anims: x.allAnimationsByName }, null, 1));
