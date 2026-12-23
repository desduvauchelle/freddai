// Experimental vitest config: runs the UNCHANGED packages/app replay test against a voiceCall.ts that is rewritten IN MEMORY
// (no product file is edited):
//   BENCH_SEND_AFTER_COMPLETE_MS=<n>  replaces `export const SEND_AFTER_COMPLETE_MS = 800;`
//   BENCH_TRACE=1                     prefixes voiceLog("voice_turn_timer"|"voice_segment"|...) with a console.error TRACE line (fake-clock ms % 100000)
import { defineConfig } from "vitest/config";
const target = process.env.BENCH_SEND_AFTER_COMPLETE_MS;
const trace = !!process.env.BENCH_TRACE;
// Vitest's on-disk module cache is keyed by file+plugin source, NOT by env, so it served the first variant's module to every later variant: it must be off.
export default defineConfig({
  plugins: [{
    name: "bench-voicecall-rewrite",
    enforce: "pre",
    transform(code, id) {
      if (!/\/desktop\/voiceCall\.ts$/.test(id) || (!target && !trace)) return null;
      let out = code;
      if (target) {
        const re = /export const SEND_AFTER_COMPLETE_MS = \d+;/;
        if (!re.test(out)) throw new Error("bench: SEND_AFTER_COMPLETE_MS declaration not found; override would be silently ineffective");
        out = out.replace(re, `export const SEND_AFTER_COMPLETE_MS = ${Number(target)};`);
      }
      if (trace) out = out.replace(/voiceLog\("(voice_turn_timer|voice_segment|voice_speech_start|voice_state)"/g, (_m, n) => `(console.error("TRACE", Date.now() % 100000, "${n}"), voiceLog)("${n}"`);
      return out;
    },
  }],
  test: { fsModuleCache: false, environment: "jsdom", include: ["src/desktop/voiceCall.replay.test.ts"], maxWorkers: 2 },
});
