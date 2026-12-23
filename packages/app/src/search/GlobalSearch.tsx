import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@freddai/ui/components/dialog';
import { Search, Folder, MessageSquare } from 'lucide-react';
import './global-search.css';

type Project = { id: string; name: string; dashboard_hidden?: boolean };
type Thread = { id: string; title: string; project: string; updated: number; status: string; archived?: boolean; deleted_at?: number | null; private?: boolean };
export type SearchResult = { id: string; kind: 'thread' | 'project'; title: string; subtitle: string; updated: number; hidden?: boolean };
const normalize = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
// Separators (space, -, _) are ignored so "ai juicing" matches "AI-JUICING-SKILLS".
const squash = (text: string) => normalize(text).split(/[\s\-_]+/).filter(Boolean).join(' ');
/** 0 exact, 1 name prefix, 2 prefix of any word in the name, null when not a strong project match. */
export function projectMatchRank(name: string, query: string): number | null {
  const q = squash(query), n = squash(name);
  if (!q || !n) return null;
  if (n === q) return 0;
  if (n.startsWith(q)) return 1;
  if (n.includes(` ${q}`)) return 2;
  return null;
}
export function searchResults(projects: Project[], threads: Thread[], query: string): SearchResult[] {
  const names = new Map(projects.map(p => [p.id, p.name]));
  const words = normalize(query).trim().split(/\s+/).filter(Boolean);
  const projectRow = (p: Project): SearchResult => ({ id: p.id, kind: 'project', title: p.name, subtitle: 'Project', updated: 0, ...(p.dashboard_hidden ? { hidden: true } : {}) });
  const rows: SearchResult[] = [
    ...threads.filter(t => !t.private && !t.archived && t.deleted_at == null && t.status !== 'deleted' && t.status !== 'archived').sort((a, b) => b.updated - a.updated).map(t => ({ id: t.id, kind: 'thread' as const, title: t.title || 'Untitled thread', subtitle: names.get(t.project) || 'Thread', updated: t.updated })),
    ...projects.map(projectRow),
  ];
  if (!words.length) return rows;
  // Strong project matches (hidden projects included) lead the list, best rank first; everything else keeps its order.
  const strong = projects.map(p => ({ p, rank: projectMatchRank(p.name, query) })).filter((x): x is { p: Project; rank: number } => x.rank !== null)
    .sort((a, b) => a.rank - b.rank || a.p.name.length - b.p.name.length).map(x => projectRow(x.p));
  const strongIds = new Set(strong.map(r => r.id));
  return [...strong, ...rows.filter(row => !(row.kind === 'project' && strongIds.has(row.id)) && words.every(word => normalize(`${row.title} ${row.subtitle}`).includes(word)))];
}
export function GlobalSearch({ open, onOpenChange, projects, threads, onSelect }: {
  open: boolean; onOpenChange: (open: boolean) => void; projects: Project[]; threads: Thread[]; onSelect: (result: SearchResult) => void;
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const id = useId();
  const results = useMemo(() => searchResults(projects, threads, query), [projects, threads, query]);
  const active = Math.min(index, Math.max(0, results.length - 1));
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && !e.altKey && !e.shiftKey && !e.isComposing) {
        e.preventDefault(); e.stopImmediatePropagation();
        if (!e.repeat) onOpenChange(!open);
      } else if (open) {
        // Keep workspace shortcuts from navigating behind the dialog.
        if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); e.stopImmediatePropagation(); onOpenChange(false); }
      }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [open, onOpenChange]);
  useEffect(() => { if (open) { setQuery(''); setIndex(0); } }, [open]);
  useEffect(() => { list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' }); }, [active, query]);
  function choose(result: SearchResult) { onOpenChange(false); onSelect(result); }
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="global-search" onOpenAutoFocus={e => { e.preventDefault(); previousFocus.current = document.activeElement as HTMLElement; input.current?.focus(); requestAnimationFrame(() => input.current?.focus()); }} onCloseAutoFocus={e => { e.preventDefault(); previousFocus.current?.focus(); }} onKeyDown={e => e.stopPropagation()}>
      <DialogTitle className="sr-only">Global search</DialogTitle>
      <DialogDescription className="sr-only">Find threads and projects. Use up and down arrows, then Enter to open.</DialogDescription>
      <div className="global-search-input"><Search size={20} aria-hidden="true" /><input ref={input} aria-label="Search threads and projects" role="combobox" aria-expanded="true" aria-controls={`${id}-results`} aria-autocomplete="list" aria-activedescendant={results.length ? `${id}-${active}` : undefined} placeholder="Search threads and projects…" value={query} onChange={e => { setQuery(e.target.value); setIndex(0); }} onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setIndex(results.length ? (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length : 0); }
        if (e.key === 'Enter' && results[active]) { e.preventDefault(); choose(results[active]); }
      }} /></div>
      <div className="global-search-label" aria-live="polite">{query.trim() ? `${results.length} results` : 'Recent threads and projects'}</div>
      <div ref={list} id={`${id}-results`} role="listbox" aria-label="Threads and projects" className="global-search-results">
        {results.map((result, i) => <button key={`${result.kind}:${result.id}`} id={`${id}-${i}`} type="button" role="option" aria-selected={i === active} tabIndex={-1} onPointerMove={() => setIndex(i)} onClick={() => choose(result)}>
          {result.kind === 'project' ? <Folder size={19} /> : <MessageSquare size={19} />}<span><strong>{result.title}</strong><small>{result.subtitle}</small></span>{result.hidden && <small className="global-search-hidden">Hidden</small>}<small>{result.kind === 'project' ? 'Project' : 'Thread'}</small>
        </button>)}
        {!results.length && <p className="global-search-empty">No threads or projects found.</p>}
      </div>
      <div className="global-search-footer">↑ ↓ to navigate · Enter to open · Esc to close</div>
    </DialogContent>
  </Dialog>;
}
