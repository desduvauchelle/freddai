import { useMemo, useState, type ReactNode } from "react";
import { DecisionNotesContext } from "../../conversation/decisions";
import { decisionNotesOf } from "../../conversation/decisionNotes";
import { inlineProposalsFor } from "../../conversation/inlineProposals";
import type { Project, Session } from "../types";
import { ProposalCard, useWaitingContext } from "./WaitingCard";
import type { Proposal, Todo } from "./api";
import { CommanderTrailingContext } from "./TrailingContext";

const NO_TODOS: readonly Todo[] = [];

export type ChiefProposalsInput = {
  /** The chief conversation these proposals belong to (null before its first message). */
  threadId: string | null;
  proposals: readonly Proposal[];
  threads: readonly Session[];
  projects: readonly Project[];
  todos?: readonly Todo[];
  name: string;
  /** The manager whose store holds the proposals; omit for Master Chief. */
  scopeProject?: string;
  onOpenThread: (id: string) => void;
  /** Called after an answer so the host re-reads the proposals. */
  refresh: () => void | Promise<void>;
};

/**
 * The one implementation of held actions in a chief conversation: pending ones as inline Yes/No cards (`questionCards`),
 * answered ones removed at once and kept as one-line `decisionNotes`. Used by the Master Chief page, the Home panel and the thread overlays.
 */
export function useChiefProposals({ threadId, proposals, threads, projects, todos = NO_TODOS, name, scopeProject, onOpenThread, refresh }: ChiefProposalsInput) {
  const [decided, setDecided] = useState<Record<string, Proposal>>({});
  // Answered proposals live on as compact lines in the conversation (persisted: they come from the stored proposals, so a reload shows them too).
  const decisionNotes = useMemo(() => decisionNotesOf([...proposals.filter(p => p.status !== "pending"), ...Object.values(decided)], threadId), [proposals, decided, threadId]);
  const waitingCtx = useWaitingContext(threads as Session[], projects as Project[], todos as Todo[], name);
  // A held action is asked once, inline, as the last thing in the conversation that made it. There is no queue: other conversations' questions and ones older than a day are not shown anywhere.
  // Before the first message there is no thread yet: only a proposal with no originating conversation (an email follow-up) can be asked here.
  const questions = inlineProposalsFor(proposals as Proposal[], threadId ?? "(no conversation yet)", true).filter(p => !decided[p.id]);
  const questionCards = questions.length > 0 ? <div className="proposal-questions" role="group" aria-label="Needs your answer">
    {questions.map(p => <ProposalCard key={p.id} proposal={p} ctx={waitingCtx} scopeProject={scopeProject}
      onDecided={r => { setDecided(d => ({ ...d, [r.id]: r })); void refresh(); }} onOpenThread={onOpenThread} />)}
  </div> : null;
  return { decisionNotes, questionCards };
}

/** Provides decision notes and the pending cards around a chief conversation. */
export function ProposalContexts({ decisionNotes, questionCards, children }: ReturnType<typeof useChiefProposals> & { children: ReactNode }) {
  return <DecisionNotesContext.Provider value={decisionNotes}><CommanderTrailingContext.Provider value={questionCards}>{children}</CommanderTrailingContext.Provider></DecisionNotesContext.Provider>;
}

/** Wraps a chief conversation so it shows pending Yes/No cards at its end and answered ones as decision notes. */
export function ChiefProposalsProvider({ children, ...input }: ChiefProposalsInput & { children: ReactNode }) {
  const p = useChiefProposals(input);
  return <ProposalContexts {...p}>{children}</ProposalContexts>;
}
