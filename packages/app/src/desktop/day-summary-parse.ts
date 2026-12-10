export type SummaryItem = { text: string; open: boolean };
export type SummarySection = { name: string; done: string[]; open: string[] };
export type ParsedSummary = {
  highlights: string[];
  overallOpen: string[];
  projects: SummarySection[];
  doneCount: number;
  openCount: number;
};

const HEADING = /^#{1,6}\s+(.+)$/;
const BOLD_ONLY = /^\*\*([^*].*?)\*\*:?$/;
const BULLET = /^(\s*)(?:[-*•]|\d+[.)])\s+(.*)$/;
const OPEN_PREFIX = /^\**open\**\s*[:\-–—]\s*/i;

const cleanName = (raw: string) => raw.trim().replace(/:+$/, "").replace(/^\*\*(.*)\*\*$/, "$1").replace(/:+$/, "").trim();

/** Strip a leading "Open:" marker; the remainder gets a capital first letter. */
export function splitOpen(text: string): SummaryItem {
  const t = text.trim();
  if (!OPEN_PREFIX.test(t)) return { text: t, open: false };
  const rest = t.replace(OPEN_PREFIX, "").trim();
  return { text: rest.charAt(0).toUpperCase() + rest.slice(1), open: true };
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

  const highlights: string[] = [];
  const overallOpen: string[] = [];
  const projects: SummarySection[] = [];
  for (const s of sections) {
    const items = s.bullets.map(splitOpen);
    if (s.name === null || s.name.toLowerCase() === "overall") {
      for (const i of items) (i.open ? overallOpen : highlights).push(i.text);
    } else {
      projects.push({ name: s.name, done: items.filter(i => !i.open).map(i => i.text), open: items.filter(i => i.open).map(i => i.text) });
    }
  }
  const doneCount = projects.reduce((n, p) => n + p.done.length, 0);
  const projectOpen = projects.reduce((n, p) => n + p.open.length, 0);
  return { highlights, overallOpen, projects, doneCount, openCount: projectOpen || overallOpen.length };
}
