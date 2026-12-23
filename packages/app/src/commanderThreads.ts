/** Commander owns one navigation entry; its own conversations live in its tools. Work it delegated into a real project is an ordinary thread of that project. */
export function isCommanderThread(thread: { project: string; origin?: { kind: string } | null }, commanderId?: string) {
  return !!commanderId && thread.project === commanderId;
}

type ChiefThread = { id: string; project: string; origin?: { kind: string; thread?: string | null } | null };
type ChiefProjectLike = { id: string; kind?: string | null; manages?: string | null };

/**
 * Which chief owns a delegated session (one with `origin.kind === "commander"`): the project of the thread that started it.
 * An origin thread that can no longer be resolved falls back to the managed project's manager (if it has one), else Master Chief.
 */
export function delegatedOwner(session: ChiefThread, sessions: readonly ChiefThread[], projects: readonly ChiefProjectLike[]): string | undefined {
  if (session.origin?.kind !== "commander") return undefined;
  const origin = session.origin.thread ? sessions.find(t => t.id === session.origin?.thread) : undefined;
  if (origin) return origin.project;
  return projects.find(p => p.kind === "manager" && p.manages === session.project)?.id ?? projects.find(p => p.kind === "commander")?.id;
}

/** Threads a chief (Master Chief or one manager) owns: its own project's threads plus the threads it delegated. */
export function delegatedThreadsOf<T extends ChiefThread>(sessions: readonly T[], projects: readonly ChiefProjectLike[], chiefProjectId: string | undefined): T[] {
  if (!chiefProjectId) return [];
  return sessions.filter(t => t.project === chiefProjectId || delegatedOwner(t, sessions, projects) === chiefProjectId);
}

/** Name (case-insensitive) of the catch-all project that holds Master Chief's one-off threads. Change it here to point History elsewhere. */
export const HISTORY_PROJECT_NAME = "PERSONAL AGENT HOME";

type ProjectNamed = ChiefProjectLike & { name: string };

export function findHistoryProject<P extends ProjectNamed>(projects: readonly P[]): P | undefined {
  const wanted = HISTORY_PROJECT_NAME.toLowerCase();
  return projects.find(p => p.name.trim().toLowerCase() === wanted);
}

/** Master Chief's History: threads it launched (origin commander) into the catch-all project. Its own conversations and threads delegated into real projects are excluded. Unsorted. */
export function historyThreadsOf<T extends ChiefThread>(sessions: readonly T[], projects: readonly ProjectNamed[], chiefProjectId: string | undefined): T[] {
  const home = findHistoryProject(projects);
  if (!home || home.id === chiefProjectId) return [];
  return delegatedThreadsOf(sessions, projects, chiefProjectId).filter(t => t.project === home.id && t.origin?.kind === "commander");
}
