// Static contract between the Scout UI and the Tauri host: every `scout_*` command the TS calls must be a registered
// `#[tauri::command]` in apps/native/src-tauri/src/desktop.rs, the argument keys must be that command's Rust parameters
// in camelCase (Tauri v2 default; no `rename_all` is used), every required parameter must be sent, and every command that
// forwards to the core host must forward a method the core actually handles. Reads source text only.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { scoutLaunchPayload } from "../scoutLaunch";

const ROOT = resolve(__dirname, "../../../../..");
const DESKTOP_RS = readFileSync(join(ROOT, "apps/native/src-tauri/src/desktop.rs"), "utf8");
const TS_ROOT = join(ROOT, "packages/app/src");

interface RustParam { name: string; camel: string; optional: boolean }
interface RustCommand { name: string; params: RustParam[]; forwards: string[] }

const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
const INJECTED = /^(State|AppHandle|Window|WebviewWindow|Webview)\b/;

/** Index of the delimiter closing the one at `open` (handles `(`/`[`/`{`/`<`). */
function matching(text: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };
  const o = text[open]!, c = pairs[o]!;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === "=" && text[i + 1] === ">") { i++; continue; }
    if (ch === "-" && text[i + 1] === ">") { i++; continue; }
    if (ch === o) depth++;
    else if (ch === c && --depth === 0) return i;
  }
  throw new Error(`unbalanced ${o} at ${open}`);
}

function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0, cur = "";
  for (const ch of s) {
    if ("(<[{".includes(ch)) depth++;
    if (")>]}".includes(ch)) depth--;
    if (ch === "," && depth === 0) { out.push(cur); cur = ""; } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map(x => x.trim()).filter(Boolean);
}

function rustCommands(src: string): Map<string, RustCommand> {
  const out = new Map<string, RustCommand>();
  const re = /#\[tauri::command(?:\([^\]]*\))?\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([a-z]+\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*\(/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const open = m.index + m[0].length - 1;
    const close = matching(src, open);
    const params = splitTop(src.slice(open + 1, close)).flatMap((p): RustParam[] => {
      const idx = p.indexOf(":");
      const name = p.slice(0, idx).trim().replace(/^mut\s+/, "");
      const type = p.slice(idx + 1).trim();
      if (INJECTED.test(type)) return [];
      return [{ name, camel: camel(name), optional: /^Option\s*</.test(type) }];
    });
    const bodyOpen = src.indexOf("{", close);
    const body = src.slice(bodyOpen, matching(src, bodyOpen));
    const forwards = [...body.matchAll(/\brpc\([^,]+,\s*"(\w+)"/g)].map(x => x[1]!);
    out.set(m[1]!, { name: m[1]!, params, forwards });
  }
  return out;
}

function registered(src: string): Set<string> {
  const start = src.indexOf("tauri::generate_handler![");
  const block = src.slice(start, matching(src, src.indexOf("[", start)));
  return new Set([...block.matchAll(/^\s*(?:#\[[^\]]*\]\s*)*(?:[\w]+::)*(\w+)\s*,?\s*(?:\/\/.*)?$/gm)].map(x => x[1]!).concat([...block.matchAll(/(?:[\w]+::)*(\w+)\s*,/g)].map(x => x[1]!)));
}

interface TsCall { command: string; file: string; line: number; keys: string[] | null; spread: boolean }

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(n => {
    if (n === "node_modules") return [];
    const p = join(dir, n);
    // The phone (src/mobile) reaches the Mac through companion operations, not Tauri commands: mobile/scout/host-contract.test.ts pins those.
    if (p === join(TS_ROOT, "mobile")) return [];
    if (statSync(p).isDirectory()) return tsFiles(p);
    return /\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n) && !/\.d\.ts$/.test(n) ? [p] : [];
  });
}

/** Top-level keys of an object literal starting at `open` (`{`); `spread` when it contains `...x`. */
function objectKeys(text: string, open: number): { keys: string[]; spread: boolean } {
  const inner = text.slice(open + 1, matching(text, open));
  const keys: string[] = [];
  let spread = false;
  for (const part of splitTop(inner)) {
    if (part.startsWith("...")) { spread = true; continue; }
    const k = /^(?:"([^"]+)"|(\w+))\s*(?::|$)/.exec(part);
    if (k) keys.push(k[1] ?? k[2]!);
  }
  return { keys, spread };
}

function tsCalls(): TsCall[] {
  const calls: TsCall[] = [];
  for (const file of tsFiles(TS_ROOT)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/["'`](scout_[a-z0-9_]+)["'`]/g)) {
      const at = m.index!;
      // Must be an invocation: `<invoker>(<generic>)?("cmd"` where the invoker is invoke/call/invokeHost/scoutInvoke/(expr).
      let before = text.slice(0, at).trimEnd();
      if (!before.endsWith("(")) continue;
      before = before.slice(0, -1).trimEnd();
      if (before.endsWith(">")) {
        let depth = 0, i = before.length - 1;
        for (; i >= 0; i--) { if (before[i] === ">" && before[i - 1] !== "=") depth++; else if (before[i] === "<" && --depth === 0) break; }
        before = before.slice(0, i).trimEnd();
      }
      if (!/(?:[iI]nvoke\w*|call|\))$/.test(before)) continue;
      let p = at + m[0].length;
      let args: { keys: string[]; spread: boolean } | null = null;
      // `call("cmd")<T>({...})` form: skip `)`, a generic, `(`.
      const rest = text.slice(p);
      const viaCall = /^\s*\)\s*/.exec(rest);
      if (viaCall && /(?:^|\W)call$/.test(before)) {
        p += viaCall[0].length;
        if (text[p] === "<") p = matching(text, p) + 1;
        if (text[p] === "(") { const q = text.slice(p + 1).search(/\S/); if (text[p + 1 + q] === "{") args = objectKeys(text, p + 1 + q); }
      } else {
        const direct = /^\s*,\s*\{/.exec(rest);
        if (direct) args = objectKeys(text, p + direct[0].length - 1);
      }
      // auto-api.ts camel-cases every top-level key itself (`tauriArgs`), so its snake_case keys reach Tauri as camelCase.
      const keys = args ? (text.includes("tauriArgs(") ? args.keys.map(camel) : args.keys) : null;
      calls.push({ command: m[1]!, file: file.slice(TS_ROOT.length + 1), line: text.slice(0, at).split("\n").length, keys, spread: args?.spread ?? false });
    }
  }
  return calls;
}

const commands = rustCommands(DESKTOP_RS);
const handlers = registered(DESKTOP_RS);
const calls = tsCalls();

describe("scout host contract (TS invoke vs Tauri commands)", () => {
  it("finds the commands and calls it checks", () => {
    expect([...commands.keys()].filter(n => n.startsWith("scout_")).length).toBeGreaterThan(40);
    expect(calls.length).toBeGreaterThan(40);
    expect(new Set(calls.map(c => c.command)).size).toBeGreaterThan(30);
  });

  it("every scout_* command the UI invokes is a registered #[tauri::command]", () => {
    const missing = calls.filter(c => !commands.has(c.command) || !handlers.has(c.command)).map(c => `${c.command} (${c.file}:${c.line})`);
    expect(missing).toEqual([]);
  });

  it("every scout_* #[tauri::command] is in generate_handler!", () => {
    expect([...commands.keys()].filter(n => n.startsWith("scout_") && !handlers.has(n))).toEqual([]);
  });

  it("argument keys are the Rust parameter names in camelCase, and required parameters are sent", () => {
    const problems: string[] = [];
    for (const c of calls) {
      const cmd = commands.get(c.command);
      if (!cmd) continue;
      const known = new Set(cmd.params.map(p => p.camel));
      for (const k of c.keys ?? []) if (!known.has(k)) problems.push(`${c.file}:${c.line} ${c.command} sends "${k}"; Rust takes [${[...known].join(", ")}]`);
      if (!c.spread) {
        const sent = new Set(c.keys ?? []);
        for (const p of cmd.params) if (!p.optional && !sent.has(p.camel)) problems.push(`${c.file}:${c.line} ${c.command} does not send required "${p.camel}"`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("commands that forward to the core host forward a method the core handles", () => {
    const core = ["scout_auto.rs", "scout_notes.rs", "scout_import.rs", "scout_mail_host.rs", "google/mod.rs"]
      .map(f => readFileSync(join(ROOT, "crates/core/src", f), "utf8")).join("\n");
    const handled = new Set<string>();
    for (const m of core.matchAll(/(?:const\s+HOST(?:_COMMANDS)?\s*:[^=]*=\s*&\[|"google_history_signals"\s*,)([^\]]*)\]/g)) for (const n of m[1]!.matchAll(/"(\w+)"/g)) handled.add(n[1]!);
    handled.add("google_history_signals");
    const unhandled: string[] = [];
    for (const cmd of commands.values()) {
      if (!cmd.name.startsWith("scout_")) continue;
      for (const f of cmd.forwards) if (!handled.has(f)) unhandled.push(`${cmd.name} -> ${f}`);
    }
    expect(unhandled).toEqual([]);
  });

  it("scoutLaunchPayload keys are the `launch` command's parameters", () => {
    const launch = commands.get("launch")!;
    const known = new Set(launch.params.map(p => p.camel));
    expect(Object.keys(scoutLaunchPayload("a", "p", "bypass", "r")).filter(k => !known.has(k))).toEqual([]);
    expect(known.has("scout")).toBe(true);
  });
});
