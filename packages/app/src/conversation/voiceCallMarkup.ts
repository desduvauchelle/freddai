/** Voice-call markup shared by transcript rendering and the call controller. */
import { normalizeForSpeech } from "./speechNormalize";

export const VOICE_CALL_SUFFIX =
  "\n\n<voice-call>Live voice call. Never repeat, quote or paraphrase what the user just said or asked, in any form, including openings like “You asked”, “Understood, so” or “Got it, you want”. Your first sentence is the result, the blocker or the decision needed. In voice calls this is critical. Use Freddy for any spoken self-reference by name, pronounced FRED-ee. Answer directly when ready. Skip canned acknowledgements, including “On it”, even after corrections. Start your final answer with <spoken>one or two short plain-language sentences to be read aloud — no markdown, no code, no lists</spoken>, then put any detail, code, links or images after it as usual. A progress update is rare, only when long work has new information (a finding, blocker or decision needed): one short <spoken> sentence with that new information, never an announcement of what you are about to do.</voice-call>";
export const SPOKEN_CAP = 300;

const VOICE_OPEN = "<voice-call>";
const VOICE_BLOCK = /\s*<voice-call>[\s\S]*?(?:<\/voice-call>|$)/g;

/**
 * Removes every `<voice-call>` instruction block from a user message and reports whether one was present. Handles a terminated block,
 * several blocks, a block that never closes (runs to the end of the text) and a tag cut part-way at the very end of a truncated
 * excerpt (`<voice-ca`, optionally followed by the excerpt's `…`).
 */
export function stripVoiceCall(text: string): { text: string; voice: boolean } {
  if (!text.includes("<v")) return { text, voice: false };
  let voice = false;
  let out = text.replace(VOICE_BLOCK, () => { voice = true; return ""; });
  const lt = out.lastIndexOf("<");
  if (lt >= 0) {
    const tail = out.slice(lt).replace(/…$/, "");
    if (tail.length >= 2 && VOICE_OPEN.startsWith(tail)) { out = out.slice(0, lt); voice = true; }
  }
  return voice ? { text: out.trimEnd(), voice } : { text, voice: false };
}

/** True when the text, minus any voice-call suffix, contains a letter or digit (not just punctuation/whitespace). */
export function hasSpeech(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(stripVoiceCall(text).text);
}

/** Assistant text for display: `<spoken>X</spoken>` becomes a plain leading paragraph; a still-open tag (streaming) is just dropped. */
export function renderSpoken(text: string): string {
  if (!text.includes("spoken>")) return text;
  return text.replace(/<spoken>([\s\S]*?)<\/spoken>[ \t]*(?:\r?\n)*/g, (_m, inner: string) => `${inner.trim()}\n\n`).replace(/<\/?spoken>/g, "");
}

/** Plain text of markdown, good enough to read aloud. */
export function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/(\*\*|__|\*|_|~~)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sentences(text: string): string[] {
  return text.match(/[^.!?]+(?:[.!?]+(?=\s|$)|$)/g)?.map(s => s.trim()).filter(Boolean) ?? [];
}

/** Caps text at `cap` characters, preferring the last sentence boundary, then the last word boundary. */
export function capSpoken(text: string, cap = SPOKEN_CAP): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= cap) return clean;
  const head = clean.slice(0, cap);
  const boundary = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  if (boundary > 0) return head.slice(0, boundary + 1);
  if (/[.!?]$/.test(head)) return head;
  const space = head.lastIndexOf(" ");
  return `${(space > 0 ? head.slice(0, space) : head).replace(/[,;:\s]+$/, "")}…`;
}

/** Text to read aloud for one reply: the `<spoken>` block, else the first two sentences of the markdown-stripped reply. Empty when there is nothing speakable. */
export function extractSpoken(reply: string): string {
  const tagged = reply.match(/<spoken>([\s\S]*?)<\/spoken>/);
  if (tagged && stripMarkdown(tagged[1])) return capSpoken(stripMarkdown(tagged[1]).replace(CANNED_OPENING, ""));
  const plain = stripMarkdown(reply.replace(/<\/?spoken>/g, " "));
  return capSpoken(sentences(plain.replace(CANNED_OPENING, "")).slice(0, 2).join(" "));
}

const CANNED_OPENING = /^\s*on it(?:[.!]+(?=\s|$)|$)\s*/i;
const OPEN_TAG = "<spoken>";
const CLOSE_TAG = "</spoken>";
export const ABBREVIATIONS = new Set(["mr", "mrs", "ms", "dr", "prof", "sr", "jr", "vs", "st", "approx", "inc", "ltd", "no"]);
export type SpokenJoin = "clause" | "sentence" | "paragraph" | "item";
/** One piece of speech handed to the voice. `join` is the kind of boundary BEFORE it (ignored for the first piece). */
export type SpokenChunk = { text: string; join: SpokenJoin; /** Epoch ms of the push in which this chunk's first text became visible. */ textTs: number };

export type SpokenStream = {
  /** Feed the CURRENT full assistant text; returns the speakable chunks completed since the last call. `now` is injectable for tests. */
  push(fullText: string, done: boolean, now?: number): SpokenChunk[];
  /** Index in the text last pushed just after the `</spoken>` that closed the block, or null while it is open / absent. */
  closedAt(): number | null;
};

const MIN_WORDS = 3;
const FALLBACK_VISIBLE_WORDS = 12; // words visible with no boundary before the fallback cut applies
const FALLBACK_CUT_WORD = 8;
/** Words that start a new clause; a cut goes BEFORE them, only with 3+ words on each side. */
export const CLAUSE_WORDS = new Set(["and", "but", "so", "because", "which", "while", "although", "though", "whereas", "then", "or", "yet", "since", "unless", "until"]);
const REAL = /[\p{L}\p{N}]/u;
const TERMINATOR = /[.!?…]+[)"'”’\]*_~`]*$/;
const CLAUSE_PUNCT = /[,;:—–]$/;
const wordOf = (token: string) => token.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

type Token = { text: string; start: number; end: number; complete: boolean; real: boolean };
type Cut = { end: number; kind: "terminator" | "clause" };

function tokenize(rest: string): Token[] {
  const tokens: Token[] = [];
  for (const m of rest.matchAll(/\S+/g)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    tokens.push({ text: m[0], start, end, complete: end < rest.length, real: REAL.test(m[0]) });
  }
  return tokens;
}

/** True when the token ends a sentence ("done.", "ok?!", "so…") and is not an abbreviation or a decimal. */
function endsSentence(token: Token): boolean {
  if (!token.complete || !TERMINATOR.test(token.text)) return false;
  const bare = token.text.replace(/[)"'”’\]*_~`]+$/, "");
  if (bare.endsWith(".") && !bare.endsWith("..")) {
    const word = /([A-Za-z][A-Za-z.]*)$/.exec(bare.slice(0, -1))?.[1]?.toLowerCase();
    if (word && (ABBREVIATIONS.has(word) || /^(?:[a-z]\.)+[a-z]$/.test(word))) return false;
  }
  return true;
}

/**
 * Finds the first valid cut in the not-yet-emitted text, or null when more text is needed. A pure function of the visible text:
 * each candidate is judged in text order and only ever moves undecided -> valid/invalid as text grows, so feeding the text in
 * any step size yields the same cuts. `clauses` enables the early cuts (first chunk of a reply only).
 */
function findCut(rest: string, clauses: boolean): Cut | null {
  const tokens = tokenize(rest);
  let realBefore = 0;
  const realEnds: number[] = []; // end offset of each real word so far
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.complete) return null;
    if (token.real) { realBefore++; realEnds.push(token.end); }
    const next = tokens[i + 1];
    // Release a complete opening answer immediately, even a single word. Keep short later fragments together.
    if (endsSentence(token)) { if ((clauses && realBefore > 0) || realBefore >= MIN_WORDS) return { end: token.end, kind: "terminator" }; continue; }
    if (!clauses) continue;
    // Boundary after this token: clause punctuation, once the word after it has started.
    if (CLAUSE_PUNCT.test(token.text) && !/\.,$/.test(token.text)) {
      if (realBefore < MIN_WORDS) continue;
      if (!next) return null;
      return { end: token.end, kind: "clause" };
    }
    // 12 words and no boundary among them: cut after the 8th word.
    if (token.real && realBefore === FALLBACK_VISIBLE_WORDS) return { end: realEnds[FALLBACK_CUT_WORD - 1], kind: "clause" };
    // Boundary before the next token: a conjunction with 3+ words on each side.
    if (next?.real && CLAUSE_WORDS.has(wordOf(next.text))) {
      if (!next.complete) return null;
      if (realBefore < MIN_WORDS) continue;
      const status = conjunction(tokens, i + 1);
      if (status === "undecided") return null;
      if (status === "valid") return { end: token.end, kind: "clause" };
    }
  }
  return null;
}

/** A conjunction cut needs 3+ words after the conjunction inside the same sentence. */
function conjunction(tokens: Token[], index: number): "valid" | "invalid" | "undecided" {
  let after = 0;
  for (let j = index + 1; j < tokens.length; j++) {
    if (tokens[j].real) after++;
    if (after >= MIN_WORDS) return "valid";
    if (endsSentence(tokens[j])) return "invalid";
  }
  return "undecided";
}

/**
 * Incremental `<spoken>` extractor for streaming replies, within the same 300-character budget as `extractSpoken`.
 * The FIRST chunk is cut at a natural clause boundary as soon as one is visible; the rest of that sentence follows as a
 * `clause` chunk, and every later chunk is a whole sentence. No chunk has fewer than 3 words unless it is all that is left.
 */
export function createSpokenStream(cap = SPOKEN_CAP): SpokenStream {
  let consumed = 0; // index into the spoken block's raw text already handled
  let used = 0;
  let finished = false;
  let closedEnd: number | null = null;
  let early = true; // no chunk emitted yet: clause cuts allowed
  let nextJoin: SpokenJoin = "sentence";
  let startSeen: number | null = null; // when the first text of the pending chunk became visible
  return {
    push(fullText, done, now = Date.now()) {
      if (finished) return [];
      const open = fullText.indexOf(OPEN_TAG);
      if (open < 0) { if (done) finished = true; return []; }
      const start = open + OPEN_TAG.length;
      const close = fullText.indexOf(CLOSE_TAG, start);
      const closed = close >= 0;
      if (closed) closedEnd = close + CLOSE_TAG.length;
      let raw = closed ? fullText.slice(start, close) : fullText.slice(start);
      if (!closed) {
        // A closing tag that is still arriving ("</spo") must not be spoken.
        const lt = raw.lastIndexOf("<");
        if (lt >= 0 && CLOSE_TAG.startsWith(raw.slice(lt))) raw = raw.slice(0, lt);
      }
      raw = raw.replace(CANNED_OPENING, "");
      const final = closed || done;
      if (final) finished = true;
      if (raw.length < consumed) return [];
      const pieces: { text: string; join: SpokenJoin; ts: number }[] = [];
      const take = (end: number, kind: "terminator" | "clause" | "rest") => {
        const text = raw.slice(consumed, end);
        pieces.push({ text, join: nextJoin, ts: startSeen ?? now });
        consumed = end;
        startSeen = null;
        early = false;
        nextJoin = kind === "clause" ? "clause" : "sentence";
        if (raw.slice(consumed).trim()) startSeen = now;
      };
      if (startSeen === null && raw.slice(consumed).trim()) startSeen = now;
      for (;;) {
        const cut = findCut(raw.slice(consumed), early);
        if (!cut) break;
        take(consumed + cut.end, cut.kind);
      }
      if (final && raw.slice(consumed).trim()) take(raw.length, "rest");
      else if (final) consumed = raw.length;
      const out: SpokenChunk[] = [];
      for (const piece of pieces) {
        const remaining = cap - used;
        if (remaining <= 0) break;
        let text = normalizeForSpeech(stripMarkdown(piece.text)).replace(/^[.!?…\s]+/, "");
        if (!REAL.test(text)) continue;
        if (text.length > remaining) { text = capSpoken(text, remaining); used = cap; } else used += text.length + 1;
        if (text) out.push({ text, join: piece.join, textTs: piece.ts });
      }
      return out;
    },
    closedAt: () => closedEnd,
  };
}
