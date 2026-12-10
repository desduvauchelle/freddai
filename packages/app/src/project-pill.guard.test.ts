import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = __dirname;
const FIX = "Use <ProjectPill> from packages/app/src/ProjectPill.tsx (the one shared project tag) instead of hand-rolling a project chip/badge. Change the recipe only in project-pill.css.";
const REMOVED_CLASSES = ["chief-chip", "thread-project-chip", "companion-project-chip", "home-request-project"];

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) { if (name !== "node_modules") files(full, out); } else out.push(full);
  }
  return out;
}
const rel = (f: string) => relative(SRC, f).split(sep).join("/");
const scanned = files(SRC).filter(f => {
  const r = rel(f);
  return /\.(tsx?|css)$/.test(f) && !/(^|\/)office[^/]*\//.test(r) && !/\.test\.tsx?$/.test(r)
    && r !== "ProjectPill.tsx" && r !== "project-pill.css";
});

describe("project pill guard", () => {
  it("finds source files to scan", () => { expect(scanned.length).toBeGreaterThan(50); });
  it("no removed project-chip class names come back", () => {
    const hits = scanned.flatMap(f => { const s = readFileSync(f, "utf8"); return REMOVED_CLASSES.filter(c => s.includes(c)).map(c => `${rel(f)}: ${c}`); });
    expect(hits, `Removed project chip classes found. ${FIX}`).toEqual([]);
  });
  it("no private ProjectChip / ProjectBadge / ProjectTag component is defined", () => {
    const re = /\b(?:function|const|let|var|class)\s+(ProjectChip|ProjectBadge|ProjectTag)\b/;
    const hits = scanned.filter(f => /\.tsx?$/.test(f)).flatMap(f => { const m = re.exec(readFileSync(f, "utf8")); return m ? [`${rel(f)}: ${m[1]}`] : []; });
    expect(hits, `Private project tag component defined. ${FIX}`).toEqual([]);
  });
  it("only project-pill.css styles .project-pill", () => {
    const hits = scanned.filter(f => f.endsWith(".css") && /\.project-pill\b/.test(readFileSync(f, "utf8"))).map(rel);
    expect(hits, `.project-pill is styled outside project-pill.css. ${FIX}`).toEqual([]);
  });
});
