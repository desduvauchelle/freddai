import type { ReactNode } from "react";

/** Minimal safe markdown for notes: headings, bullets, paragraphs, **bold**, `code`, [links](http…). Never injects HTML. */
const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\((?:https?:\/\/|mailto:)[^)\s]+\))/g;

export function renderInline(text: string, onLink?: (url: string) => void): ReactNode[] {
  return text.split(INLINE).filter(Boolean).map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) return <code key={i}>{part.slice(1, -1)}</code>;
    const m = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
    if (m) return <a key={i} href={m[2]} target="_blank" rel="noreferrer noopener" onClick={e => { if (onLink) { e.preventDefault(); onLink(m[2]!); } }}>{m[1]}</a>;
    return part;
  });
}

export function NoteMarkdown({ markdown, onLink }: { markdown: string; onLink?: (url: string) => void }) {
  const blocks: ReactNode[] = [];
  let bullets: string[] = [];
  const flush = () => {
    if (!bullets.length) return;
    const items = bullets; bullets = [];
    blocks.push(<ul key={`u${blocks.length}`}>{items.map((b, i) => <li key={i}>{renderInline(b, onLink)}</li>)}</ul>);
  };
  for (const raw of markdown.split("\n")) {
    const line = raw.trimEnd();
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bullet) { bullets.push(bullet[1]!); continue; }
    flush();
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) { const level = Math.min(h[1]!.length + 1, 6); const Tag = `h${level}` as "h2"; blocks.push(<Tag key={`h${blocks.length}`}>{renderInline(h[2]!, onLink)}</Tag>); }
    else if (line.trim()) blocks.push(<p key={`p${blocks.length}`}>{renderInline(line, onLink)}</p>);
  }
  flush();
  return <div className="scout-note-md">{blocks}</div>;
}
