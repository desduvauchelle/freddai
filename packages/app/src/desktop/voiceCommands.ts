/**
 * Spoken commands for the voice call's "Just listen" mode.
 *   ENTER:  <wake word> just listen        ("Freddy, just listen", "Hey Freddie just listen now")
 *   RESUME: only while listening: "okay, now you can go" / "<wake word>, go ahead"
 * The phrase must stand at the start or the end of a transcript segment; quoted phrases and reported speech ("he said Freddy go ahead") are normal speech.
 * `parseListenCommand` is pure; `ListenVoiceGate` adds the small amount of state the controller needs (duplicate guard, a wake word split from its command).
 */

export type ListenCommand = "listen" | "resume";
export type ListenParse = { command: ListenCommand | null; before: string; after: string; matched?: string };

/** A repeated command (or the next half of a split one) within this window is treated as the same command. */
export const VOICE_COMMAND_WINDOW_MS = 3000;

export const WAKE = ["freddy", "freddie", "freddi", "fredy", "fredi"];
/** Filler directly in front of a command that belongs to it. */
const LEAD_FILLER = new Set(["okay", "ok", "um", "uh", "hmm", "hey", "alright"]);
/** Filler that may trail a command. */
const TAIL_FILLER = new Set(["now", "please", "okay", "ok", "um", "uh"]);
const REPORTING = new Set(["said", "says", "say", "saying", "told", "tell", "tells", "write", "wrote", "type", "typed", "quote", "quoted"]);

const OBJECT = new Set(["me", "him", "her", "them", "us", "you"]);

type Slot = string | string[];
const ENTER: Slot[] = [WAKE, "just", "listen"];
const RESUME_GO: Slot[][] = [
  [["okay", "ok"], "now", "you", "can", "go"],
  ["now", "you", "can", "go"],
  [["okay", "ok"], "you", "can", "go", "now"],
  [WAKE, "go", "ahead"],
];

type Word = { norm: string; start: number; end: number };

function words(text: string): Word[] {
  const out: Word[] = [];
  for (const m of text.matchAll(/[\p{L}\p{N}'’]+/gu)) {
    const norm = m[0].toLowerCase().replace(/['’]/g, "");
    if (norm) out.push({ norm, start: m.index!, end: m.index! + m[0].length });
  }
  return out;
}

function slotMatches(slot: Slot, norm: string) { return typeof slot === "string" ? slot === norm : slot.includes(norm); }
function matchAt(ws: Word[], i: number, pattern: Slot[]): boolean {
  if (i + pattern.length > ws.length) return false;
  return pattern.every((slot, k) => slotMatches(slot, ws[i + k].norm));
}

/** True when index `idx` of the original text sits inside a "double", “curly” or 'single' quotation. */
function insideQuotes(text: string, idx: number): boolean {
  let dq = false, sq = false;
  for (let i = 0; i < idx; i++) {
    const c = text[i];
    if (c === '"') dq = !dq;
    else if (c === "“") dq = true;
    else if (c === "”") dq = false;
    else if (c === "'" || c === "‘" || c === "’") {
      const prev = text[i - 1], next = text[i + 1];
      const opens = c === "‘" || (c === "'" && (!prev || /[\s(["“]/.test(prev)));
      if (!sq && opens && next && /[\p{L}\p{N}]/u.test(next)) sq = true;
      else if (sq && (c === "’" || c === "'") && !(next && /\p{L}/u.test(next))) sq = false;
    }
  }
  return dq || sq;
}

/** "said X", "told me X": a reporting verb (optionally with its object pronoun) right in front of word `i`. */
function reported(ws: Word[], i: number): boolean {
  const prev = ws[i - 1]?.norm;
  if (!prev) return false;
  if (REPORTING.has(prev)) return true;
  return OBJECT.has(prev) && i > 1 && REPORTING.has(ws[i - 2].norm);
}

const tidyBefore = (s: string) => s.trim().replace(/[\s,;:\-–—]+$/u, "").trim();
const tidyAfter = (s: string) => s.trim().replace(/^[\s,.;:!?\-–—]+/u, "").trim();

/** Finds a Just listen command at a boundary of one transcript segment. `resume` phrases only count while `listening`. */
export function parseListenCommand(text: string, listening: boolean): ListenParse {
  const none: ListenParse = { command: null, before: text.trim(), after: "" };
  const ws = words(text);
  if (!ws.length) return none;
  const candidates: { command: ListenCommand; i: number; len: number }[] = [];
  for (let i = 0; i < ws.length; i++) {
    if (matchAt(ws, i, ENTER)) candidates.push({ command: "listen", i, len: ENTER.length });
    if (listening) for (const p of RESUME_GO) if (matchAt(ws, i, p)) candidates.push({ command: "resume", i, len: p.length });
  }
  for (const cand of candidates) {
    let first = cand.i;
    while (first > 0 && LEAD_FILLER.has(ws[first - 1].norm)) first--;
    let last = cand.i + cand.len - 1;
    while (last + 1 < ws.length && (ws[last + 1].norm === "now" || ws[last + 1].norm === "please")) last++;
    // Trailing filler counts only when nothing else follows it.
    let tailEnd = last;
    while (tailEnd + 1 < ws.length && TAIL_FILLER.has(ws[tailEnd + 1].norm)) tailEnd++;
    const wordsAfter = tailEnd + 1 < ws.length;
    if (!wordsAfter) last = tailEnd;
    const prefixSpeech = first > 0;
    const suffixSpeech = last + 1 < ws.length;
    if (prefixSpeech && suffixSpeech) continue; // embedded mid-sentence
    if (insideQuotes(text, ws[first].start) || insideQuotes(text, ws[cand.i].start)) continue;
    if (reported(ws, first) || reported(ws, cand.i)) continue;
    const before = tidyBefore(text.slice(0, ws[first].start));
    const after = tidyAfter(text.slice(ws[last].end));
    return { command: cand.command, before, after, matched: text.slice(ws[first].start, ws[last].end) };
  }
  return none;
}

/** A segment that is nothing but a wake word ("Freddy,"): its command may arrive in the next segment. */
export function isLoneWakeWord(text: string): boolean {
  const ws = words(text);
  return ws.length === 1 && WAKE.includes(ws[0].norm);
}

export type VoiceRoute =
  | { kind: "pass"; segments: string[] }
  | { kind: "hold" }
  | { kind: "drop"; command: ListenCommand }
  | { kind: "command"; command: ListenCommand; before: string; after: string; matched: string; merged: boolean };

/** The few bits of state around the pure parser: duplicate guard and a wake word held for the next segment. */
export class ListenVoiceGate {
  private held: { text: string; turnComplete?: number | null } | null = null;
  private heldTimer: ReturnType<typeof setTimeout> | null = null;
  private last: { command: ListenCommand; at: number } | null = null;

  route(raw: string, listening: boolean, now: number, turnComplete: number | null | undefined, onHoldExpired: () => void): VoiceRoute {
    const text = raw.trim();
    const held = this.takeHeld();
    if (held) {
      const merged = `${held.text} ${text}`;
      const parsed = parseListenCommand(merged, listening);
      if (parsed.command) return this.fire(parsed, now, true);
      return { kind: "pass", segments: [held.text, text] };
    }
    // A repeated delivery of the command that just fired is dropped, whichever side of the toggle we are on now.
    if (this.last && now - this.last.at < VOICE_COMMAND_WINDOW_MS) {
      const dup = parseListenCommand(text, true);
      if (dup.command === this.last.command && !dup.before && !dup.after) return { kind: "drop", command: dup.command };
    }
    const parsed = parseListenCommand(text, listening);
    if (parsed.command) return this.fire(parsed, now, false);
    if (isLoneWakeWord(text)) {
      this.held = { text, turnComplete };
      this.heldTimer = setTimeout(() => { this.heldTimer = null; onHoldExpired(); }, VOICE_COMMAND_WINDOW_MS);
      return { kind: "hold" };
    }
    return { kind: "pass", segments: [text] };
  }

  private fire(parsed: ListenParse, now: number, merged: boolean): VoiceRoute {
    this.last = { command: parsed.command!, at: now };
    return { kind: "command", command: parsed.command!, before: parsed.before, after: parsed.after, matched: parsed.matched ?? "", merged };
  }

  takeHeld() {
    if (this.heldTimer) { clearTimeout(this.heldTimer); this.heldTimer = null; }
    const held = this.held;
    this.held = null;
    return held;
  }

  reset() { this.takeHeld(); this.last = null; }
}
