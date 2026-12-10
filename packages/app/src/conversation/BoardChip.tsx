import type { ReactNode } from 'react';
import { FileText } from 'lucide-react';
import { useThreadLinks } from './ThreadLinksContext';
import './ThreadCard.css';

/** Inline chip for a `freddai://board/<id>` link. Without a host that can open boards it is plain text, so it never looks clickable when it is inert. */
export function BoardChip({ boardId, title, children }: { boardId: string; title?: string; children: ReactNode }) {
  const links = useThreadLinks();
  const info = links?.boardInfo?.(boardId);
  const bare = typeof children === 'string' && children.startsWith('freddai://');
  const label = bare ? info?.title || 'Board' : children;
  if (!links?.openBoard) return <span title={title}>{label}</span>;
  return <button type="button" className="thread-chip" data-status={info?.status === 'failed' ? 'failed' : 'unknown'} title={title ?? info?.title} onClick={() => links.openBoard?.(boardId)}>
    <FileText size={12} aria-hidden="true" /><span>{label}</span>{info?.status === 'failed' && <span className="thread-chip-dot" aria-label="Refresh failed" />}
  </button>;
}
