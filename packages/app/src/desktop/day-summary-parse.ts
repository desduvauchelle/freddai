export type SummaryItem = { text: string; open: boolean };
/** One bullet: its text with thread refs (`[T7]`) removed, and those refs in order of appearance. */
export type SummaryEntry = { text: string; refs: string[] };
export type SummarySection = { name: string; done: SummaryEntry[]; open: SummaryEntry[] };
export type ParsedSummary = {
  highlights: SummaryEntry[];
  overallOpen: SummaryEntry[];
  projects: SummarySection[];
  doneCount: number;
  openCount: number;
};

const HEADING = /^#{1,6}\s+(.+)$/;
const BOLD_ONLY = /^\*\*([^*].*?)\*\*:?$/;
const BULLET = /^(\s*)(?:[-*•]|\d+[.)])\s+(.*)$/;
const OPEN_PREFIX = /^\**open\**\s*[:\-–—]\s*/i;

const cleanName = (raw: string) => raw.trim().replace(/:+$/, "").replace(/^\*\*(.*)\*\*$/, "$1").replace(/:+$/, "").trim();

const REF_LIST = String.raw`T\d+(?:\s*[,;&/]\s*T\d+)*`;
const BRACKET_REFS = new RegExp(String.raw`\[\s*(${REF_LIST})\s*\]`, "gi");
const TRAILING_PAREN_REFS = new RegExp(String.raw`\s*\(\s*(${REF_LIST})\s*\)(?=\s*[.!?]?\s*$)`, "i");

/** Removes thread refs from raw markdown (for the unstructured fallback, where refs cannot be resolved into links). Markdown links like `[T7](url)` stay. */
export function stripThreadRefs(markdown: string): string {
  return markdown.split("\n").map(line => {
    const stripped = line.replace(new RegExp(String.raw`\[\s*${REF_LIST}\s*\](?!\()`, "gi"), " ");
    if (stripped === line) return line;
    const indent = /^\s*/.exec(stripped)![0];
    return indent + stripped.slice(indent.length).replace(/\s{2,}/g, " ").replace(/\s+([.,;:!?])/g, "$1").trim();
  }).join("\n");
}

/** Pulls every thread ref (`[T7]`, `[T3][T12]`, `[T3, T12]`, trailing `(T7)`) out of a bullet and tidies the spacing it leaves behind. */
export function extractRefs(raw: string): SummaryEntry {
  const refs: string[] = [];
  const collect = (list: string) => { for (const r of list.match(/T\d+/gi) ?? []) { const key = r.toUpperCase(); if (!refs.includes(key)) refs.push(key); } };
  let text = raw.replace(BRACKET_REFS, (_, list: string) => { collect(list); return " "; });
  text = text.replace(TRAILING_PAREN_REFS, (_, list: string) => { collect(list); return " "; });
  if (!refs.length) return { text: raw.trim(), refs };
  text = text.replace(/\s{2,}/g, " ").replace(/\s+([.,;:!?])/g, "$1").trim();
  return { text, refs };
}

/** Strip a leading "Open:" marker; a plain lowercase first word is capitalised. */
export function splitOpen(text: string): SummaryItem {
  const t = text.trim();
  if (!OPEN_PREFIX.test(t)) return { text: t, open: false };
  const rest = t.replace(OPEN_PREFIX, "").trim();
  // Only an all-lowercase first word gets a capital; "iPhone", "iOS", "macOS" keep their casing.
  const first = rest.split(/\s/, 1)[0];
  return { text: /^[a-z]+$/.test(first) ? rest.charAt(0).toUpperCase() + rest.slice(1) : rest, open: true };
}

/** Parses the day-summary prompt format; returns null when it has no heading or no bullets so callers show the raw markdown. */
export function parseDaySummary(markdown: string): ParsedSummary | null {
  const sections: { name: string | null; bullets: string[] }[] = [{ name: null, bullets: [] }];
  let sawHeading = false;
  let lastBullet = false;
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (!line.trim()) { lastBullet = false; continue; }
    const trimmed = line.trim();
    const heading = trimmed.match(HEADING) ?? (BULLET.test(line) ? null : trimmed.match(BOLD_ONLY));
    if (heading) {
      const name = cleanName(heading[1]);
      if (name) { sections.push({ name, bullets: [] }); sawHeading = true; lastBullet = false; continue; }
    }
    const current = sections[sections.length - 1].bullets;
    const bullet = line.match(BULLET);
    if (bullet) {
      // A nested sub-bullet belongs to its parent.
      if (bullet[1].length > 0 && lastBullet && current.length) current[current.length - 1] += ` ${bullet[2].trim()}`;
      else { current.push(bullet[2].trim()); lastBullet = true; }
    } else if (lastBullet && current.length) {
      current[current.length - 1] += ` ${trimmed}`;
    }
  }
  if (!sawHeading || sections.every(s => s.bullets.length === 0)) return null;

  const highlights: SummaryEntry[] = [];
  const overallOpen: SummaryEntry[] = [];
  const projects: SummarySection[] = [];
  for (const s of sections) {
    const items = s.bullets.map(b => { const { text, refs } = extractRefs(b); return { ...splitOpen(text), refs }; });
    const entry = (i: { text: string; refs: string[] }): SummaryEntry => ({ text: i.text, refs: i.refs });
    if (s.name === null || s.name.toLowerCase() === "overall") {
      for (const i of items) (i.open ? overallOpen : highlights).push(entry(i));
    } else {
      projects.push({ name: s.name, done: items.filter(i => !i.open).map(entry), open: items.filter(i => i.open).map(entry) });
    }
  }
  const doneCount = projects.reduce((n, p) => n + p.done.length, 0);
  const projectOpen = projects.reduce((n, p) => n + p.open.length, 0);
  return { highlights, overallOpen, projects, doneCount, openCount: projectOpen || overallOpen.length };
}
