import { createContext, useContext, useMemo, type ReactNode } from 'react';

export type ThreadLinkStatus = 'running' | 'waiting' | 'done' | 'failed' | 'interrupted' | 'unknown';
export type ThreadLinkInfo = { title: string; projectName?: string; status: ThreadLinkStatus; error?: string };
export type BoardLinkInfo = { title: string; status: 'ok' | 'refreshing' | 'failed' };
export type ThreadLinks = {
  openThread: (id: string) => void; threadInfo: (id: string) => ThreadLinkInfo | undefined;
  projectName?: (id: string) => string | undefined;
  /** Opens a board (`freddai://board/<id>`). Absent where Boards are not available, so board links stay plain text. */
  openBoard?: (id: string) => void; boardInfo?: (id: string) => BoardLinkInfo | undefined;
};

/** Lets transcript cards open other threads and read their live status. Absent outside the desktop and companion apps. */
export const ThreadLinksContext = createContext<ThreadLinks | undefined>(undefined);
export const useThreadLinks = () => useContext(ThreadLinksContext);

export type LinkableThread = { id: string; title: string; project: string; status: string; error?: string | null; pending?: unknown };

export function linkStatus(thread: Pick<LinkableThread, 'status' | 'pending'>): ThreadLinkStatus {
  if (thread.status === 'failed') return 'failed';
  if (thread.status === 'interrupted') return 'interrupted';
  if (thread.pending || thread.status === 'waiting') return 'waiting';
  if (thread.status === 'running' || thread.status === 'starting') return 'running';
  if (thread.status === 'done' || thread.status === 'archived') return 'done';
  return 'unknown';
}

/** Adapts an app's live thread and project lists, so cards re-render as polling refreshes them. */
export function ThreadLinksProvider({ threads, projects, onOpen, boards, onOpenBoard, children }: {
  threads: readonly LinkableThread[]; projects: readonly { id: string; name: string }[]; onOpen: (id: string) => void; children: ReactNode;
  boards?: readonly { id: string; title: string; status: BoardLinkInfo['status'] }[]; onOpenBoard?: (id: string) => void;
}) {
  const value = useMemo<ThreadLinks>(() => {
    const byId = new Map(threads.map(t => [t.id, t]));
    const names = new Map(projects.map(p => [p.id, p.name]));
    const boardById = boards && new Map(boards.map(p => [p.id, p]));
    return {
      openThread: onOpen,
      projectName: id => names.get(id),
      ...(onOpenBoard ? { openBoard: onOpenBoard, boardInfo: (id: string) => { const p = boardById?.get(id); return p && { title: p.title, status: p.status }; } } : {}),
      threadInfo: id => {
        const t = byId.get(id);
        return t && { title: t.title, projectName: names.get(t.project), status: linkStatus(t), error: t.error ?? undefined };
      },
    };
  }, [threads, projects, onOpen, boards, onOpenBoard]);
  return <ThreadLinksContext.Provider value={value}>{children}</ThreadLinksContext.Provider>;
}
