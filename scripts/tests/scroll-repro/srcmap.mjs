// Resolve raw stack frames ("fn@/@fs/.../File.tsx:L:C" as captured by xprobe.js) to original file:line through the Vite dev server's inline source maps.
import { TraceMap, originalPositionFor } from '/Users/denisduvauchelle/Documents/code/freddai/node_modules/.pnpm/@jridgewell+trace-mapping@0.3.31/node_modules/@jridgewell/trace-mapping/dist/trace-mapping.mjs';
const BASE = process.env.BASE || 'http://127.0.0.1:14731';
const mods = new Map();
const root = '/Users/denisduvauchelle/Documents/code/freddai/';
async function load(urlPath) {
  if (mods.has(urlPath)) return mods.get(urlPath);
  let tm = null;
  try {
    const txt = await (await fetch(BASE + urlPath)).text();
    const m = txt.match(/\/\/# sourceMappingURL=data:application\/json;(?:charset=utf-8;)?base64,([A-Za-z0-9+/=]+)/);
    if (m) tm = new TraceMap(JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')));
  } catch { }
  mods.set(urlPath, tm); return tm;
}
const short = p => (p || '').replace(/^.*\/freddai\//, '').replace(/^\.\.\/\.\.\/\.\.\//, '').replace(/^\/@fs\/.*\/freddai\//, '');
export async function resolveFrame(fr) {
  const m = fr.match(/^(.*?)@?(\/[^\s:]+?)(\?[^:\s]*)?:(\d+):(\d+)$/) || fr.match(/^(.*?)\s*\(?(\/[^\s:()]+?)(\?[^:\s]*)?:(\d+):(\d+)\)?$/);
  if (!m) return fr;
  const [, fn, p, q, line, col] = m;
  if (!/\.(tsx?|jsx?|mjs)$/.test(p) || /node_modules/.test(p) && !/@fs/.test(p)) { return `${fn || '?'} ${short(p)}:${line}`; }
  const tm = await load(p + (q && /^\?v=/.test(q) ? q : ''));
  if (!tm) return `${fn || '?'} ${short(p)}:${line}:${col} (no map)`;
  const o = originalPositionFor(tm, { line: +line, column: +col - 1 });
  return o.source ? `${fn || o.name || '?'} ${short(o.source.replace(/^.*?\/(packages|apps)\//, '$1/'))}:${o.line}` : `${fn || '?'} ${short(p)}:${line}:${col} (unmapped)`;
}
export async function resolveKey(key) { // "api | frame1 < frame2"
  const [head, rest] = key.includes(' | ') ? key.split(/ \| (.*)/s) : ['', key];
  const frs = rest.split(' < ');
  const out = []; for (const f of frs) out.push(await resolveFrame(f));
  return (head ? head + ' | ' : '') + out.join(' < ');
}
