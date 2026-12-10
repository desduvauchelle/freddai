import { describe, expect, it } from "vitest";
import { buildTree, fileKind, footerSummary, formatSize, joinPath, limitChildren, skillTemplate } from "./skill-tree";
import type { SkillEntry } from "../buckets/bucket-skills";

const f = (path: string, size = 10): SkillEntry => ({ path, name: path.split("/").pop()!, kind: "file", size, mtime: 1 });
const d = (path: string): SkillEntry => ({ path, name: path.split("/").pop()!, kind: "dir", size: 0, mtime: 1 });

describe("skill-tree", () => {
  it("builds a nested tree with SKILL.md first, then folders, then files", () => {
    const t = buildTree([f("tone/b.txt"), f("tone/refs/price.pdf"), d("tone/refs"), f("tone/SKILL.md"), f("tone/a.txt")], "tone");
    expect(t.map(n => n.name)).toEqual(["SKILL.md", "refs", "a.txt", "b.txt"]);
    expect(t[1].children.map(n => n.path)).toEqual(["tone/refs/price.pdf"]);
  });
  it("synthesises missing parent folders", () => {
    const t = buildTree([f("tone/x/y/z.md")], "tone");
    expect(t[0].children[0].children[0].path).toBe("tone/x/y/z.md");
  });
  it("detects file kinds", () => {
    expect(fileKind("SKILL.md")).toBe("markdown");
    expect(fileKind("a.CSV")).toBe("text");
    expect(fileKind("a.pdf")).toBe("pdf");
    expect(fileKind("a.PNG")).toBe("image");
    expect(fileKind("a.zip")).toBe("other");
    expect(fileKind("Makefile")).toBe("other");
  });
  it("formats sizes and the footer", () => {
    expect(formatSize(0)).toBe("0 B");
    expect(formatSize(2048)).toBe("2.0 KB");
    expect(formatSize(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(footerSummary([f("t/a", 1024 * 1024), d("t/r"), f("t/b", 1024 * 1024)])).toBe("2 files · 2.0 MB");
    expect(footerSummary([f("t/a", 1)])).toBe("1 file · 1 B");
  });
  it("limits long folders to 50", () => {
    const xs = Array.from({ length: 73 }, (_, i) => i);
    expect(limitChildren(xs, false)).toMatchObject({ hidden: 23 });
    expect(limitChildren(xs, false).shown).toHaveLength(50);
    expect(limitChildren(xs, true).hidden).toBe(0);
  });
  it("joins paths and rejects traversal", () => {
    expect(joinPath("tone/refs", " a.md ")).toBe("tone/refs/a.md");
    expect(() => joinPath("tone", "../x")).toThrow();
    expect(() => joinPath("tone", "a/b")).toThrow();
  });
  it("templates frontmatter and instructions", () => {
    const s = skillTemplate("tone");
    expect(s).toContain("name: tone");
    expect(s).toContain("# Instructions");
  });
});
