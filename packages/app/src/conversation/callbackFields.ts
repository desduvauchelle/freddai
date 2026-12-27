import { cleanExcerpt, quoteExcerpt } from './quote';

const LABEL = 'STATUS|REQUEST|ASK|RESULT|PROOF|DECIDE|YOU CHECK|NEXT';
// `**STATUS: DONE**` / `**STATUS:** DONE`, and `**LABEL:** text` / `**LABEL**` / `**LABEL:**` (own line, text on the following lines).
const STATUS_LINE = /^[ \t]*(?:#{1,6}[ \t]*)?\*\*STATUS[ \t]*:[ \t]*([^*\n]+?)[ \t]*\*\*[ \t]*$/;
const FIELD_LINE = new RegExp(`^[ \\t]*(?:#{1,6}[ \\t]*)?\\*\\*(${LABEL})[ \\t]*:?[ \\t]*\\*\\*[ \\t]*:?[ \\t]*(.*)$`);
const STATUS_INLINE = /^[ \t]*(?:#{1,6}[ \t]*)?\*\*STATUS[ \t]*:?[ \t]*\*\*[ \t]*:?[ \t]*(.+)$/;
const BOLD_HEAD = /^[ \t]*(?:#{1,6}[ \t]*)?\*\*[^*\n]+\*\*[ \t]*:?[ \t]*$/;
const RULE = /^[ \t]*(-{3,}|\*{3,}|_{3,})[ \t]*$/;
const FENCE = /^[ \t]*(```|~~~)/;
export const IMAGE_LINE = /^[ \t]*!\[[^\]]*\]\([^)]*\)[ \t]*$/;

export type CardFields = {
  status: string | null;
  /** REQUEST (legacy name ASK) as one plain line. */
  request: string | null;
  /** RESULT as markdown. */
  result: string | null;
  /** Inline markdown on one line. */
  proof: string | null;
  /** Markdown image lines that belong to the proof. */
  proofImages: string[];
  decide: string | null;
  youCheck: string | null;
  next: string | null;
  /** The reply without those fields. */
  rest: string;
  /** True when at least one field was recognised. */
  found: boolean;
};

export const isStatusLine = (line: string) => STATUS_LINE.test(line) || STATUS_INLINE.test(line);
const isFieldLine = (line: string) => STATUS_LINE.test(line) || FIELD_LINE.test(line) || STATUS_INLINE.test(line) || BOLD_HEAD.test(line);
/** One line of inline markdown (links, `code`, bold kept). */
const mdLine = (lines: string[]) => lines.join(' ').replace(/\s+/g, ' ').trim() || null;
const plain = (lines: string[]) => quoteExcerpt(lines.join('\n'), 2000) || null;

/**
 * Splits a reply into the fields of the owner's thread card (STATUS, REQUEST/ASK, RESULT, PROOF, DECIDE, YOU CHECK) and the rest.
 * Both label forms are understood; a field ends at the next bold label line, a rule, or (one-line form) the end of its paragraph.
 * Fenced code is never searched. Image-only lines directly after PROOF belong to the proof.
 */
export function extractCardFields(text: string): CardFields {
  const lines = text.split('\n');
  const out: CardFields = { status: null, request: null, result: null, proof: null, proofImages: [], decide: null, youCheck: null, next: null, rest: '', found: false };
  const rest: string[] = [];
  let fenced = false;
  // A rule right before a card field only introduced the card.
  const dropIntroRule = () => {
    let k = rest.length;
    while (k > 0 && !rest[k - 1].trim()) k--;
    if (k > 0 && RULE.test(rest[k - 1])) rest.length = k - 1;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE.test(line)) { fenced = !fenced; rest.push(line); continue; }
    if (fenced) { rest.push(line); continue; }
    const status = STATUS_LINE.exec(line);
    if (status) { dropIntroRule(); out.found = true; out.status ??= status[1].trim(); continue; }
    const si = STATUS_INLINE.exec(line);
    if (si) { dropIntroRule(); out.found = true; out.status ??= quoteExcerpt(si[1], 200) || null; continue; }
    const head = FIELD_LINE.exec(line);
    if (!head) { rest.push(line); continue; }
    const label = head[1], inline = head[2].trim();
    // Own-line form runs to the next label or rule; one-line form to the end of its paragraph.
    let end = i + 1, inFence = false;
    while (end < lines.length) {
      const l = lines[end];
      if (FENCE.test(l)) inFence = !inFence;
      if (!inFence && (isFieldLine(l) || RULE.test(l) || (inline && !l.trim()))) break;
      end++;
    }
    const body = [inline, ...lines.slice(i + 1, end)].filter((l, k) => k > 0 || l);
    dropIntroRule();
    out.found = true;
    let images: string[] = [];
    let next = end;
    if (label === 'PROOF') {
      images = body.filter(l => IMAGE_LINE.test(l)).map(l => l.trim());
      let k = end;
      while (k < lines.length && !lines[k].trim()) k++;
      while (k < lines.length && IMAGE_LINE.test(lines[k])) { images.push(lines[k].trim()); k++; next = k; }
    }
    const textLines = label === 'PROOF' ? body.filter(l => !IMAGE_LINE.test(l)) : body;
    if (label === 'REQUEST' || label === 'ASK') out.request ??= plain(textLines);
    else if (label === 'RESULT') out.result ??= textLines.join('\n').trim() || null;
    else if (label === 'PROOF') { out.proof ??= mdLine(textLines); out.proofImages.push(...images); }
    else if (label === 'DECIDE') out.decide ??= mdLine(textLines);
    else if (label === 'NEXT') out.next ??= mdLine(textLines);
    else if (label === 'YOU CHECK') out.youCheck ??= mdLine(textLines);
    i = next - 1;
  }
  out.rest = trimRules(rest.join('\n')).replace(/\n{3,}/g, '\n\n').trim();
  if (!out.found) out.rest = text;
  return out;
}

/** A rule at the very start or end only introduced or closed the card. */
function trimRules(text: string): string {
  const lines = text.split('\n');
  while (lines.length && (!lines[0].trim() || RULE.test(lines[0]))) lines.shift();
  while (lines.length && (!lines.at(-1)!.trim() || RULE.test(lines.at(-1)!))) lines.pop();
  return lines.join('\n');
}

/** Lines that are only an image, in order, and the markdown without them (fenced code ignored). */
export function splitImages(text: string): { images: string[]; text: string } {
  const images: string[] = [], rest: string[] = [];
  let fenced = false;
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) fenced = !fenced;
    if (!fenced && IMAGE_LINE.test(line)) images.push(line.trim()); else rest.push(line);
  }
  return images.length ? { images, text: rest.join('\n').replace(/\n{3,}/g, '\n\n').trim() } : { images, text };
}

const LABELS = ['STATUS', 'REQUEST', 'ASK', 'RESULT', 'PROOF', 'DECIDE', 'YOU CHECK', 'NEXT'];
/** While streaming, a final line that is only the start of a field label ("**PRO") would flash before it becomes a field; hide it. */
export function hidePartialLabel(text: string): string {
  const cut = text.lastIndexOf('\n') + 1;
  const last = text.slice(cut).trim();
  if (!last.startsWith('**') || last.length > 16) return text;
  const word = last.replace(/^\*+/, '').replace(/[:*\s]+$/, '').toUpperCase();
  return LABELS.some(l => l.startsWith(word)) && /^[A-Za-z ]*$/.test(word) ? text.slice(0, cut).trimEnd() : text;
}

const MAX = 110;
const SENTENCE_END = /^(.*?[.!?])(?:\s+|$)/;
/** One short sentence: whitespace normalised, first sentence only, at most ~110 chars, cut at a word boundary with an ellipsis. */
export function clipSentence(text: string, max = MAX): string {
  const t = cleanExcerpt(text);
  const m = SENTENCE_END.exec(t);
  // Keep dots inside "e.g." / "v1.2" / "3.5" together by only ending on a dot followed by space+capital or end.
  let s = t;
  if (m) {
    const first = m[1], after = t.slice(m[0].length);
    if (!after || /^[A-Z0-9"“(\[]/.test(after)) s = first;
  }
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const word = cut.replace(/\s+\S*$/, '');
  return (word.length >= max * 0.5 ? word : cut).replace(/[\s,;:.\-–—]+$/, '') + '…';
}

const REQUEST_MAX = 90;
/** An old to-do title can be the first line of a long prompt: drop parenthetical asides (also an unclosed trailing one) and host-clipping ellipses. */
function tidy(text: string): string {
  let t = cleanExcerpt(text), prev = '';
  while (t !== prev) { prev = t; t = t.replace(/\s*\([^()]*\)/g, ''); }
  t = t.replace(/\s*\([^)]*$/, '');
  // The host clips mid-word ("…bucket actions s..."): the last word is then a fragment, so drop it and say it was cut.
  const cut = t.length >= 100 && /\S(…|\.{3})$/.test(t); // the host clips at 100 characters
  t = t.replace(/\s*(…|\.{3})$/, '');
  if (cut && /\s/.test(t)) t = t.replace(/\s+\S*$/, '');
  t = t.replace(/[\s:,;(\-–—]+$/, '').trim();
  return cut && t ? t + '…' : t;
}

const low = (s: string) => cleanExcerpt(s).toLowerCase();
/**
 * The Request line: the reply's REQUEST/ASK field (single-target cards only), else the host's task subject, else the thread title.
 * A candidate that is the user's raw message (equal to it, or starting with its first 60 characters) is skipped; null when nothing is left.
 */
export function shortRequest({ reply, subject, title, header, raw }: {
  reply?: string | null; subject?: string | null; title?: string | null; /** The title already shown in the card header: a title candidate equal to it would only repeat it. */ header?: string | null; raw?: (string | undefined | null)[];
}): string | null {
  const raws = (raw ?? []).filter((r): r is string => !!r?.trim()).map(low);
  const isRaw = (c: string) => {
    const k = low(c);
    const bare = k.replace(/\s*(…|\.{3})$/, '');
    return raws.some(r => k === r || (r.length >= 20 && k.startsWith(r.slice(0, 60)))
      || (bare.length >= 12 && r.startsWith(bare)) || (r.length >= 12 && bare.startsWith(r.replace(/\s*(…|\.{3})$/, ''))));
  };
  for (const candidate of [reply, subject, title]) {
    if (!candidate?.trim()) continue;
    if (header && low(candidate) === low(header)) continue;
    if (isRaw(candidate)) continue;
    const s = clipSentence(tidy(candidate), REQUEST_MAX).replace(/[\s:,;(\-–—]+$/, '');
    if (s && !isRaw(s)) return s;
  }
  return null;
}

const PARTIAL_LABEL = new RegExp(`^[ \\t]*\\*\\*(${LABEL})\\b[^*]*\\*?$`);
/**
 * Master Chief is a plain chat: the thread status card at the end of one of its own replies is never shown. The STATUS line goes, and so does the
 * RESULT of finished work (the reply above already says it). Whatever only the card says stays as plain text without its label: a RESULT with no
 * reply above it or on unfinished work, the proof, and last the question for the owner. Text without a card is returned unchanged.
 * `live`: the reply is still streaming, so a half-written label or the rule that introduces the card stays hidden too.
 */
export function plainChiefReply(text: string, live = false): string {
  let source = text;
  if (live) {
    source = hidePartialLabel(source);
    const cut = source.lastIndexOf('\n') + 1;
    if (PARTIAL_LABEL.test(source.slice(cut)) || source.slice(cut).trim() === '*') source = source.slice(0, cut);
  }
  const f = extractCardFields(source);
  if (!f.status && !f.result && !f.decide && !f.youCheck) return live && source.includes('\n') ? source.replace(/\n[ \t]*-{1,}[ \t]*\n*$/, '\n').trimEnd() : source;
  const finished = !f.status || /^(DONE|RESEARCH ONLY)\b/i.test(f.status);
  const parts = [f.rest, finished && f.rest ? null : f.result, f.proof, ...f.proofImages, f.decide, f.youCheck, f.next].filter(Boolean);
  // A reply that was nothing but a status still says something.
  return parts.join('\n\n') || (live ? '' : f.status ?? '');
}
