/** Pure helpers for the bucket skill file tree. Paths are relative to the bucket folder and start with the skill name. */
import type { SkillEntry } from "../buckets/bucket-skills";

export type FileKind = "markdown" | "text" | "pdf" | "image" | "other";
export interface TreeNode { name: string; path: string; kind: "file" | "dir"; size: number; mtime: number; children: TreeNode[] }

const TEXT_EXT = new Set(["md", "markdown", "txt", "json", "csv", "yaml", "yml"]);
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg"]);
export const IMAGE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" };
export const PAGE_LIMIT = 50;

export const extOf = (name: string): string => { const i = name.lastIndexOf("."); return i <= 0 ? "" : name.slice(i + 1).toLowerCase(); };

export function fileKind(name: string): FileKind {
  const e = extOf(name);
  if (e === "md" || e === "markdown") return "markdown";
  if (TEXT_EXT.has(e)) return "text";
  if (e === "pdf") return "pdf";
  if (IMAGE_EXT.has(e)) return "image";
  return "other";
}
export const isTextFile = (name: string): boolean => { const k = fileKind(name); return k === "markdown" || k === "text"; };

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "N files · X MB" (folders are not counted). */
export function footerSummary(entries: SkillEntry[]): string {
  const files = entries.filter(e => e.kind === "file");
  const total = files.reduce((s, e) => s + e.size, 0);
  return `${files.length} ${files.length === 1 ? "file" : "files"} · ${formatSize(total)}`;
}

const sortNodes = (a: TreeNode, b: TreeNode): number => {
  if (a.name === "SKILL.md") return -1;
  if (b.name === "SKILL.md") return 1;
  if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
};

/** Builds the tree under the skill folder (root children = contents of `<skill>/`). Missing parent dirs are synthesised. SKILL.md sorts first, then folders, then files. */
export function buildTree(entries: SkillEntry[], skill: string): TreeNode[] {
  const root: TreeNode = { name: skill, path: skill, kind: "dir", size: 0, mtime: 0, children: [] };
  const dirs = new Map<string, TreeNode>([[skill, root]]);
  const ensureDir = (path: string): TreeNode => {
    const hit = dirs.get(path); if (hit) return hit;
    const i = path.lastIndexOf("/");
    const parent = ensureDir(i < 0 ? skill : path.slice(0, i));
    const node: TreeNode = { name: path.slice(i + 1), path, kind: "dir", size: 0, mtime: 0, children: [] };
    parent.children.push(node); dirs.set(path, node); return node;
  };
  for (const e of [...entries].sort((a, b) => a.path.length - b.path.length)) {
    if (e.path === skill) continue;
    if (!e.path.startsWith(`${skill}/`)) continue;
    const i = e.path.lastIndexOf("/");
    if (e.kind === "dir") { const d = ensureDir(e.path); d.mtime = e.mtime; continue; }
    ensureDir(e.path.slice(0, i)).children.push({ name: e.name || e.path.slice(i + 1), path: e.path, kind: "file", size: e.size, mtime: e.mtime, children: [] });
  }
  const sortAll = (n: TreeNode) => { n.children.sort(sortNodes); n.children.forEach(sortAll); };
  sortAll(root);
  return root.children;
}

/** Splits children into the visible slice and the "+ N more" remainder. */
export function limitChildren<T>(children: T[], expanded: boolean, limit = PAGE_LIMIT): { shown: T[]; hidden: number } {
  if (expanded || children.length <= limit) return { shown: children, hidden: 0 };
  return { shown: children.slice(0, limit), hidden: children.length - limit };
}

/** Joins a folder path and a child name; rejects names that would escape the folder. */
export function joinPath(dir: string, name: string): string {
  const clean = name.trim();
  if (!clean || clean === "." || clean === ".." || /[\\/]/.test(clean)) throw new Error(`Invalid name "${name}": use a single file or folder name without slashes`);
  return `${dir}/${clean}`;
}

export const SKILL_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

export function skillTemplate(name: string): string {
  return `---\nname: ${name}\ndescription: Describe when this skill should be used.\n---\n\n# Instructions\n\nWrite the steps the agent should follow.\n`;
}
