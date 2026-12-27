/** Voice-call markup shared by transcript rendering and the call controller. */
import { normalizeForSpeech } from "./speechNormalize";

export const VOICE_CALL_SUFFIX =
  "\n\n<voice-call>Live voice call. Never repeat, quote or paraphrase what the user just said or asked, in any form or any opening, including “You asked”, “Understood, so” or “Got it, you want”. Your first sentence is the result, the blocker or the decision needed. In voice calls this is critical. After you act on any request, the whole reply is one short word or line in the tag, such as <spoken>Sent.</spoken>, “On it.”, “I’ve launched a thread.” or “Okay, I’ve updated it.” (only for a change that is already finished), and then only the thread link if there is one. Nothing about what the thread is doing or will do, what changed, or what was asked. Bad: “Sent. The split-screen thread is now making the right pane the full Office page.” Good: “Sent.” Bad: “Okay, I’ve sent a thread to update the spacing between the buttons.” Good: “Okay, I’ve launched a thread.” Only a failure, a blocker, a decision you need or a fact the user does not know yet (“Not live yet.”) may follow. A real question gets a real answer. Use Freddy for any spoken self-reference by name, pronounced FRED-ee. Answer directly when ready. Never acknowledge before you have acted, even after corrections. Say a task started or is running only after the start returned a thread id; if a start failed, say so and why in your first spoken sentence. Start your final answer with <spoken>the shortest plain-language reply to be read aloud, a few words after an action and at most two sentences for an answer — no markdown, no code, no lists</spoken>, then add after it only what the spoken part did not say: detail, code, links or images. Never repeat or reword the spoken sentences after the tag. If the spoken part is the whole answer, stop at </spoken> and write nothing after it. A progress update is rare, only when long work has new information (a finding, blocker or decision needed): one short <spoken> sentence with that new information, never an announcement of what you are about to do. Before you send, compare your draft with what the user just said and delete every sentence that echoes it, inside and after the spoken part.</voice-call>";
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

const OPEN_TAG = "<spoken>";
const CLOSE_TAG = "</spoken>";
/** One real `<spoken>` block. `end` is just after `</spoken>`, or null while the block is open (`textEnd` then runs to the end of the text). */
type SpokenBlock = { start: number; textStart: number; textEnd: number; end: number | null };
type SpokenScan = { blocks: SpokenBlock[]; /** Offsets of `</spoken>` tags that close nothing. */ strays: number[]; /** Where the usable text ends: before a tag still arriving at the very end (`<spo`, `</spok`). */ cut: number };

const FENCE = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}(?=[^`\n]*(?:\n|$))|~{3,})[^\n]*/;
const isPartialTag = (tail: string) => tail.length > 1 && [OPEN_TAG, CLOSE_TAG].some(tag => tag !== tail && tag.startsWith(tail));

/** The `</spoken>` that closes a block. One quoted in the block's own code span ("`</spoken>`") does not; one right after a finished span ("`x`</spoken>") does. */
function closingTag(text: string, from: number): number {
  for (let at = text.indexOf(CLOSE_TAG, from); at >= 0; at = text.indexOf(CLOSE_TAG, at + 1)) {
    if (text[at - 1] !== "`" || at === from || text.slice(from, at).split("`").length % 2 === 1) return at;
  }
  return -1;
}

/**
 * The only place that decides what is a real `<spoken>` tag. A tag inside an inline code span or a fenced code block is just text.
 * A backtick run that is not closed yet quotes the rest of its paragraph, so a tag seen while streaming never opens a block and then
 * turns out to be quoted. Text after a closed block is always outside code, so callers may scan from there.
 */
function scanSpoken(text: string): SpokenScan {
  const scan: SpokenScan = { blocks: [], strays: [], cut: text.length };
  if (!text.includes("<")) return scan;
  let i = 0;
  let paragraphEnd = -1; // end of the paragraph around `i`, found when a backtick needs it
  while (i < text.length) {
    if (i === 0 || text[i - 1] === "\n") {
      const newline = text.indexOf("\n", i);
      const fence = FENCE.exec(text.slice(i, newline < 0 ? text.length : newline));
      if (fence) {
        const close = new RegExp(`\\n[ \\t>]*${fence[1][0]}{${fence[1].length},}[ \\t]*(?=\\n|$)`, "g");
        close.lastIndex = i + fence[0].length;
        const end = close.exec(text);
        if (!end) return scan;
        i = end.index + end[0].length;
        continue;
      }
    }
    const char = text[i];
    if (char === "\\") { i += 2; continue; }
    if (char === "`") {
      if (paragraphEnd < i) {
        const gap = /\n[ \t]*\n/g;
        gap.lastIndex = i;
        paragraphEnd = gap.exec(text)?.index ?? text.length;
      }
      const runs = /`+/g;
      runs.lastIndex = i;
      const run = runs.exec(text)![0].length;
      i = paragraphEnd; // unless the span closes
      for (let m = runs.exec(text); m && m.index < paragraphEnd; m = runs.exec(text)) {
        if (m[0].length === run) { i = m.index + run; break; }
      }
      continue;
    }
    if (char === "<") {
      if (text.startsWith(OPEN_TAG, i)) {
        const textStart = i + OPEN_TAG.length;
        const close = closingTag(text, textStart);
        if (close < 0) {
          const lt = text.lastIndexOf("<");
          if (lt >= textStart && isPartialTag(text.slice(lt))) scan.cut = lt;
          scan.blocks.push({ start: i, textStart, textEnd: scan.cut, end: null });
          return scan;
        }
        i = close + CLOSE_TAG.length;
        scan.blocks.push({ start: textStart - OPEN_TAG.length, textStart, textEnd: close, end: i });
        continue;
      }
      if (text.startsWith(CLOSE_TAG, i)) { scan.strays.push(i); i += CLOSE_TAG.length; continue; }
      if (isPartialTag(text.slice(i))) { scan.cut = i; return scan; }
    }
    i++;
  }
  return scan;
}

/** True when the text has a real `<spoken>` block (open or closed), not just a mention of the tag in code. */
export function hasSpokenBlock(text: string): boolean {
  return text.includes(OPEN_TAG) && scanSpoken(text).blocks.length > 0;
}

const WORD = /[\p{L}\p{M}\p{N}]+|[%$€£+<>=]|-(?=\d)/gu;
const wordsIn = (text: string) => text.toLowerCase().match(WORD) ?? [];
/** What may stand before the first repeated word: emphasis or an opening quote, never list, heading or fence markup. */
const PLAIN_START = /^\s*[*_`"'“‘(]*$/;

/**
 * Where a repeat of `words` at the start of `body` ends: an offset, "partial" when the body stops part-way through it, or null when it says
 * something else. Case, punctuation and emphasis do not matter. The repeat must end a sentence or paragraph and leave no markup half open.
 */
function repeatEnd(body: string, words: string[]): number | "partial" | null {
  let n = 0;
  let end = 0;
  for (const match of body.matchAll(WORD)) {
    if (n === words.length) break;
    if (n === 0 && !PLAIN_START.test(body.slice(0, match.index))) return null;
    const word = match[0].toLowerCase();
    end = match.index + match[0].length;
    if (word !== words[n]) return end === body.length && words[n].startsWith(word) ? "partial" : null;
    n++;
  }
  if (!n) return null;
  if (n < words.length) return "partial";
  const close = /^[*_`"'”’)]*(?:[.!?…:]+[*_`"'”’)]*(?=\s|$)|(?=[ \t]*(?:\n[ \t]*\n|\s*$)))/.exec(body.slice(end));
  if (!close) return null;
  end += close[0].length;
  return [/\*+/, /_+/, /`+/].some(mark => body.slice(0, end).split(mark).length % 2 === 0) ? null : end;
}

/**
 * The text after a `<spoken>` block without what the bubble already says: a repeat at the start, or a whole later paragraph (never in a code
 * fence). While streaming, text that may still turn out to be the repeat is held back, so it does not flash up and vanish.
 */
function withoutRepeat(body: string, spoken: string, streaming: boolean): string {
  const words = wordsIn(spoken);
  if (!words.length) return body;
  const start = repeatEnd(body, words);
  if (start === "partial" && streaming) return "";
  const rest = typeof start === "number" ? body.slice(start) : body;
  const parts = rest.split(/(\n[ \t]*\n)/); // paragraph, gap, paragraph, ...
  let fence = "";
  let out = "";
  for (let i = 0; i < parts.length; i += 2) {
    const inFence = fence !== "";
    for (const line of parts[i].split("\n")) {
      const mark = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(`{3,}|~{3,})/.exec(line)?.[1];
      if (!mark) continue;
      if (!fence) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length) fence = "";
    }
    if (!inFence && i > 0) {
      const end = repeatEnd(parts[i], words);
      if (typeof end === "number" && !parts[i].slice(end).trim()) continue;
      if (end === "partial" && streaming && i === parts.length - 1) continue;
    }
    out += (i > 0 ? parts[i - 1] : "") + parts[i];
  }
  return out;
}

/** The text cut at its real tags, untrimmed, tags removed. Text that repeats the `<spoken>` block before it is left out. Display only: speech reads `scanSpoken` directly. */
function spokenPieces(text: string, streaming: boolean): { spoken: boolean; text: string }[] {
  const { blocks, strays, cut } = scanSpoken(text);
  const pieces: { spoken: boolean; text: string }[] = [];
  let at = 0;
  const plain = (to: number) => {
    let out = "";
    for (const stray of strays) if (stray >= at && stray < to) { out += text.slice(at, stray); at = stray + CLOSE_TAG.length; }
    out += text.slice(at, to);
    if (out) pieces.push({ spoken: false, text: out });
  };
  for (const block of blocks) {
    plain(block.start);
    pieces.push({ spoken: true, text: text.slice(block.textStart, block.textEnd) });
    at = block.end ?? cut;
  }
  plain(cut);
  let spoken = "";
  return pieces.map((piece, i) => {
    if (piece.spoken) { spoken = piece.text; return piece; }
    return spoken ? { ...piece, text: withoutRepeat(piece.text, spoken, streaming && i === pieces.length - 1) } : piece;
  });
}

/** Assistant text for display without a bubble: `<spoken>X</spoken>` becomes a plain leading paragraph; a tag still open or arriving (streaming) is just dropped. */
export function renderSpoken(text: string, streaming = false): string {
  if (!text.includes("<")) return text;
  const pieces = spokenPieces(text, streaming);
  return pieces.map((piece, i) => {
    if (piece.spoken) return i === pieces.length - 1 && !text.endsWith(CLOSE_TAG) ? piece.text : `${piece.text.trim()}\n\n`;
    return pieces[i - 1]?.spoken ? piece.text.replace(/^[ \t]*(?:\r?\n)*/, "") : piece.text;
  }).join("");
}

/**
 * An assistant reply split at its real `<spoken>` blocks, in order, blank parts dropped. A still-open tag (streaming) runs to the end;
 * a tag cut part-way at the very end (`<spo`, `</spok`) is held back.
 */
export function splitSpoken(text: string, streaming = false): { spoken: boolean; text: string }[] {
  const pieces = spokenPieces(text, streaming).filter(piece => piece.text.trim());
  return pieces.some(piece => piece.spoken) ? pieces.map(piece => ({ ...piece, text: piece.text.trim() })) : pieces;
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

/** Speech for a finished reply that has no `<spoken>` block at all: its first two sentences, chunked like a tagged reply. */
export function untaggedSpeech(reply: string): SpokenChunk[] {
  const text = extractSpoken(reply);
  return text ? createSpokenStream().push(`${OPEN_TAG}${text}${CLOSE_TAG}`, true) : [];
}

/** Text to read aloud for one reply: the `<spoken>` block, else the first two sentences of the markdown-stripped reply. Empty when there is nothing speakable. */
export function extractSpoken(reply: string): string {
  const block = scanSpoken(reply).blocks.find(b => b.end !== null);
  const tagged = block ? stripMarkdown(reply.slice(block.textStart, block.textEnd)) : "";
  if (tagged) return capSpoken(withoutCannedOpening(tagged));
  const plain = stripMarkdown(reply.replace(/<\/?spoken>/g, " "));
  return capSpoken(sentences(withoutCannedOpening(plain)).slice(0, 2).join(" "));
}

const CANNED_OPENING = /^\s*on it(?:[.!]+(?=\s|$)|$)\s*/i;
/** Drops an "On it." that only opens a longer reply. On its own it is the whole answer and is spoken. */
const withoutCannedOpening = (text: string) => { const rest = text.replace(CANNED_OPENING, ""); return rest.trim() ? rest : text; };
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
      const block = fullText.includes(OPEN_TAG) ? scanSpoken(fullText).blocks[0] : undefined;
      if (!block) { if (done) finished = true; return []; }
      const closed = block.end !== null;
      if (closed) closedEnd = block.end;
      let raw = fullText.slice(block.textStart, block.textEnd);
      if (!closed) {
        // A closing tag that is still arriving ("</spo") must not be spoken.
        const lt = raw.lastIndexOf("<");
        if (lt >= 0 && CLOSE_TAG.startsWith(raw.slice(lt))) raw = raw.slice(0, lt);
      }
      const final = closed || done;
      // Until the block ends, "On it." may still turn out to be the opening of a longer reply.
      raw = final ? withoutCannedOpening(raw) : raw.replace(CANNED_OPENING, "");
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
