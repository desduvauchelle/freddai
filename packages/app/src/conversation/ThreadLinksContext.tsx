import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { ThreadModelParts } from './threadModelLabel';

export type ThreadLinkStatus = 'running' | 'waiting' | 'done' | 'failed' | 'interrupted' | 'unknown';
export type ThreadLinkInfo = { title: string; projectName?: string; status: ThreadLinkStatus; error?: string; /** The assistant and model the thread runs on; absent when the host did not say. */ model?: string; /** The same assistant and model, split and coloured as the composer pill draws it. */ modelParts?: ThreadModelParts; /** The project's colour; absent when the host has none. */ projectColor?: string; /** Whether the thread is pinned in the host's live list; absent when unknown. */ pinned?: boolean };
export type BoardLinkInfo = { title: string; status: 'ok' | 'refreshing' | 'failed' };
export type ThreadLinks = {
  openThread: (id: string) => void; threadInfo: (id: string) => ThreadLinkInfo | undefined;
  projectName?: (id: string) => string | undefined;
  projectColor?: (id: string) => string | undefined;
  /** Pins or unpins a thread through the host's own pin path. Absent where the host cannot, so cards show no pin. */
  setPinned?: (id: string, pinned: boolean) => void;
  /** Opens a board (`freddai://board/<id>`). Absent where Boards are not available, so board links stay plain text. */
  openBoard?: (id: string) => void; boardInfo?: (id: string) => BoardLinkInfo | undefined;
};

/** Lets transcript cards open other threads and read their live status. Absent outside the desktop and companion apps. */
export const ThreadLinksContext = createContext<ThreadLinks | undefined>(undefined);
export const useThreadLinks = () => useContext(ThreadLinksContext);

export type LinkableThread = { id: string; title: string; project: string; status: string; error?: string | null; pending?: unknown; pinned?: boolean };

export function linkStatus(thread: Pick<LinkableThread, 'status' | 'pending'>): ThreadLinkStatus {
  if (thread.status === 'failed') return 'failed';
  if (thread.status === 'interrupted') return 'interrupted';
  if (thread.pending || thread.status === 'waiting') return 'waiting';
  if (thread.status === 'running' || thread.status === 'starting') return 'running';
  if (thread.status === 'done' || thread.status === 'archived') return 'done';
  return 'unknown';
}

/** Adapts an app's live thread and project lists, so cards re-render as polling refreshes them. */
export function ThreadLinksProvider<T extends LinkableThread = LinkableThread>({ threads, projects, onOpen, boards, onOpenBoard, modelLabel, modelParts, setPinned, children }: {
  threads: readonly T[]; projects: readonly { id: string; name: string; color?: string }[]; onOpen: (id: string) => void; children: ReactNode;
  boards?: readonly { id: string; title: string; status: BoardLinkInfo['status'] }[]; onOpenBoard?: (id: string) => void;
  /** Names the model a thread runs on, or returns undefined when unknown. */ modelLabel?: (thread: T) => string | undefined;
  /** The model label split into coloured parts; omit and cards show the plain label. */ modelParts?: (thread: T) => ThreadModelParts | undefined;
  /** Pins or unpins a thread; omit where the host cannot, and cards show no pin. */ setPinned?: (id: string, pinned: boolean) => void;
}) {
  const value = useMemo<ThreadLinks>(() => {
    const byId = new Map(threads.map(t => [t.id, t]));
    const names = new Map(projects.map(p => [p.id, p.name]));
    const colors = new Map(projects.map(p => [p.id, p.color]));
    const boardById = boards && new Map(boards.map(p => [p.id, p]));
    return {
      openThread: onOpen,
      projectName: id => names.get(id),
      projectColor: id => colors.get(id) || undefined,
      ...(setPinned ? { setPinned } : {}),
      ...(onOpenBoard ? { openBoard: onOpenBoard, boardInfo: (id: string) => { const p = boardById?.get(id); return p && { title: p.title, status: p.status }; } } : {}),
      threadInfo: id => {
        const t = byId.get(id);
        return t && { title: t.title, projectName: names.get(t.project), status: linkStatus(t), error: t.error ?? undefined, model: modelLabel?.(t), modelParts: modelParts?.(t), projectColor: colors.get(t.project) || undefined, pinned: !!t.pinned };
      },
    };
  }, [threads, projects, onOpen, boards, onOpenBoard, modelLabel, modelParts, setPinned]);
  return <ThreadLinksContext.Provider value={value}>{children}</ThreadLinksContext.Provider>;
}
