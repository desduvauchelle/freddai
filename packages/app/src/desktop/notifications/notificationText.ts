/** Converts agent markdown into plain text for OS notifications / toasts (which cannot render markdown). */

const STATUS_LABELS: Record<string, string> = {
  "DONE": "Done",
  "BLOCKED": "Blocked",
  "NEEDS YOUR CHECK": "Needs your check",
  "DECISION NEEDED": "Decision needed",
  "RESEARCH ONLY": "Research only",
};

const TLDR_LINE = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?\s*TL;?DR\s*:?\s*(?:\*\*|__)?\s*:?\s*(.*)$/i;
const STATUS_LINE = /^\s*(?:\*\*|__)?\s*STATUS\s*:\s*(?:\*\*|__)?\s*([^*_\n]+?)\s*(?:\*\*|__)?\s*$/i;
const CARD_FIELD = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)\s*(ASK|REQUEST|PROOF|YOU CHECK|DECIDE|NEXT)\s*(?:\*\*|__)\s*:?\s*$/;

export function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)\*(?!\w)/g, "$1$2")
    .replace(/(^|[^\w])_(?!\s)([^_\n]+?)_(?!\w)/g, "$1$2")
    .replace(/~~(.+?)~~/g, "$1")
    .replace(/\*\*|__/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const sp = cut.lastIndexOf(" ");
  const nl = cut.lastIndexOf("\n");
  const at = Math.max(sp, nl);
  return `${(at > max * 0.5 ? cut.slice(0, at) : cut).replace(/[\s,;:.\-–—]+$/, "")}…`;
}

/** Plain-text lines for a block of markdown lines (no card handling). */
function plainLines(lines: string[]): string[] {
  const out: string[] = [];
  let fence = false;
  for (const raw of lines) {
    if (/^\s*(```|~~~)/.test(raw)) { fence = !fence; continue; }
    if (fence) continue;
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(raw)) continue; // rules
    let line = raw.replace(/^\s*>+\s?/, "").replace(/^\s*#{1,6}\s+/, "");
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    line = bullet ? `• ${stripInlineMarkdown(bullet[1])}` : stripInlineMarkdown(line);
    if (line === "•" || line === "• ") continue;
    out.push(line);
  }
  return out;
}

function join(lines: string[]): string {
  return lines.join("\n").replace(/\n{2,}/g, "\n").trim();
}

export function notificationTextFromMarkdown(md: string, opts: { maxLength?: number } = {}): { body: string; status?: string } {
  const max = opts.maxLength ?? 200;
  const all = (md ?? "").replace(/\r\n?/g, "\n").split("\n");

  // Thread card: from the last STATUS line (plus a preceding rule) to the end.
  let status: string | undefined;
  let end = all.length;
  for (let i = all.length - 1; i >= 0; i--) {
    const m = STATUS_LINE.exec(all[i]);
    if (m) {
      const key = m[1].trim().toUpperCase();
      status = STATUS_LABELS[key] ?? (key.charAt(0) + key.slice(1).toLowerCase());
      end = i;
      const blank = () => { while (end > 0 && /^\s*([-*_])(\s*\1){2,}\s*$|^\s*$/.test(all[end - 1])) end--; };
      blank();
      // The card opens with the request; that is not part of the reply.
      if (end > 0 && /^\s*\*\*REQUEST:?\*\*/i.test(all[end - 1])) { end--; blank(); }
      break;
    }
  }
  // A card without STATUS: drop trailing field-style sections too.
  if (status === undefined) {
    const f = all.findIndex(l => CARD_FIELD.test(l));
    if (f > 0 && all.slice(0, f).some(l => l.trim())) {
      end = f;
      while (end > 0 && /^\s*([-*_])(\s*\1){2,}\s*$|^\s*$/.test(all[end - 1])) end--;
    }
  }
  const lines = all.slice(0, end);

  let selected: string[] = [];
  const t = lines.findIndex(l => TLDR_LINE.test(l));
  if (t >= 0) {
    const first = TLDR_LINE.exec(lines[t])![1];
    selected.push(first);
    for (let i = t + 1; i < lines.length; i++) {
      const l = lines[i];
      // The TLDR ends at the next heading / bold-only section header / rule after content.
      if (selected.some(s => s.trim()) && (/^\s*#{1,6}\s/.test(l) || /^\s*(\*\*|__)[^*_]+(\*\*|__)\s*:?\s*$/.test(l) || /^\s*([-*_])(\s*\1){2,}\s*$/.test(l))) break;
      // A blank line followed by a non-list paragraph also ends it.
      if (!l.trim() && selected.some(s => s.trim())) {
        const next = lines.slice(i + 1).find(x => x.trim());
        if (!next || !/^\s*(?:[-*+]|\d+[.)])\s+/.test(next)) break;
      }
      selected.push(l);
    }
  } else {
    selected = lines;
  }

  let body = join(plainLines(selected));
  if (!body && selected !== lines) body = join(plainLines(lines));
  body = truncate(body, max);
  if (status) body = body ? `${status} · ${body}` : status;
  return { body, status };
}

/** Body text for a notification; the status prefix is already included. */
export function notificationBody(md: string, maxLength = 200): string {
  return notificationTextFromMarkdown(md, { maxLength }).body;
}

export function notificationTitle(title: string, fallback = "Thread"): string {
  const t = stripInlineMarkdown((title ?? "").replace(/^\s*#{1,6}\s+/, "")).replace(/\s+/g, " ").trim();
  return t || fallback;
}
