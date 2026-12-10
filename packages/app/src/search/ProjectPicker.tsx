import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@freddai/ui/components/dialog';
import { Search, Folder, Check } from 'lucide-react';
import './global-search.css';

type Project = { id: string; name: string; path?: string | null };
type Thread = { project: string; updated: number };
const normalize = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const isSubsequence = (word: string, text: string) => { let i = 0; for (const ch of text) if (ch === word[i] && ++i === word.length) return true; return word.length === 0; };

// Rank per word: 0 prefix of name, 1 substring of name, 2 subsequence of name, 3 path only; -1 no match.
function wordRank(word: string, name: string, path: string): number {
  if (name.startsWith(word)) return 0;
  if (name.includes(word)) return 1;
  if (isSubsequence(word, name)) return 2;
  if (path.includes(word) || isSubsequence(word, path)) return 3;
  return -1;
}

export function fuzzyProjects<P extends Project>(projects: P[], threads: Thread[], query: string): P[] {
  const recent = new Map<string, number>();
  for (const t of threads) recent.set(t.project, Math.max(recent.get(t.project) ?? 0, t.updated));
  const words = normalize(query).trim().split(/\s+/).filter(Boolean);
  const scored: { project: P; rank: number; recent: number; name: string }[] = [];
  for (const project of projects) {
    const name = normalize(project.name);
    const path = normalize(project.path || '');
    let rank = 0;
    let ok = true;
    for (const word of words) {
      const r = wordRank(word, name, path);
      if (r < 0) { ok = false; break; }
      rank = Math.max(rank, r);
    }
    if (ok) scored.push({ project, rank, recent: recent.get(project.id) ?? 0, name });
  }
  scored.sort((a, b) => a.rank - b.rank || b.recent - a.recent || a.name.localeCompare(b.name));
  return scored.map(s => s.project);
}

export function ProjectPicker({ open, onOpenChange, projects, threads, value, onSelect }: {
  open: boolean; onOpenChange: (open: boolean) => void; projects: Project[]; threads: Thread[]; value: string; onSelect: (projectId: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const id = useId();
  const results = useMemo(() => fuzzyProjects(projects, threads, query), [projects, threads, query]);
  const active = Math.min(index, Math.max(0, results.length - 1));
  useEffect(() => { if (open) { setQuery(''); setIndex(0); } }, [open]);
  useEffect(() => { list.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: 'nearest' }); }, [active, query]);
  function choose(project: Project) { onSelect(project.id); onOpenChange(false); }
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="global-search project-picker" onOpenAutoFocus={e => { e.preventDefault(); previousFocus.current = document.activeElement as HTMLElement; input.current?.focus(); requestAnimationFrame(() => input.current?.focus()); }} onCloseAutoFocus={e => { e.preventDefault(); previousFocus.current?.focus(); }} onKeyDown={e => e.stopPropagation()}>
      <DialogTitle className="sr-only">Choose project</DialogTitle>
      <DialogDescription className="sr-only">Search projects. Use up and down arrows, then Enter to select.</DialogDescription>
      <div className="global-search-input"><Search size={20} aria-hidden="true" /><input ref={input} aria-label="Search projects" role="combobox" aria-expanded="true" aria-controls={`${id}-results`} aria-autocomplete="list" aria-activedescendant={results.length ? `${id}-${active}` : undefined} placeholder="Search projects…" value={query} onChange={e => { setQuery(e.target.value); setIndex(0); }} onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setIndex(results.length ? (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length : 0); }
        if (e.key === 'Enter' && results[active]) { e.preventDefault(); choose(results[active]); }
        if (e.key === 'Escape') { e.preventDefault(); onOpenChange(false); }
      }} /></div>
      <div ref={list} id={`${id}-results`} role="listbox" aria-label="Projects" className="global-search-results">
        {results.map((project, i) => <button key={project.id} id={`${id}-${i}`} type="button" role="option" aria-selected={i === active} data-active={i === active} data-current={project.id === value || undefined} tabIndex={-1} onPointerMove={() => setIndex(i)} onClick={() => choose(project)}>
          <Folder size={19} /><span><strong>{project.name}</strong><small>{project.path || 'Project'}</small></span>{project.id === value && <Check size={16} aria-label="Current project" />}
        </button>)}
        {!results.length && <p className="global-search-empty">No projects match.</p>}
      </div>
      <div className="global-search-footer">↑ ↓ to navigate · Enter to select · Esc to close</div>
    </DialogContent>
  </Dialog>;
}
