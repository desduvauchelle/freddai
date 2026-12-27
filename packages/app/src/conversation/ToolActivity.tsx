import { useMemo } from 'react';
import { useCardOpen } from './useCardOpen';
import { ScrollArea } from '@freddai/ui/components/scroll-area';
import type { Message } from '../desktop/types';
import { parseTodos } from './todos';
import { TodoChecklist } from './TodoList';
import { ToolText } from './ToolText';
import { ThreadCard } from './ThreadCard';
import { parseStartedTasks, recoveredStarts, startReason, type RecoveredStarts } from './startTask';
import { createContext } from 'react';
import { parseGmailCards, parseSentDrafts } from './gmailCardData';
import { GmailCards, SentDraftsContext } from './GmailCards';
import { plainFailure, toolNotices, type Notices } from './toolNotices';
import { useContext } from 'react';

type Outcome = { recovered?: boolean; failed?: boolean; quiet?: boolean; declined?: boolean; alert?: string; held?: boolean; /** Same failure as an earlier call of the turn: its red line is merged into that one. */ repeat?: boolean };

// One label per call: the two proven-retry mechanisms keep "Recovered"; calls the agent worked around say so quietly.
function outcomeLabel(n?: Outcome) {
  if (!n) return null;
  if (n.recovered) return { text: 'Recovered', tone: 'quiet' };
  if (n.declined) return { text: 'Declined', tone: 'quiet' };
  if (n.quiet) return { text: 'Failed, then recovered', tone: 'quiet' };
  if (n.held) return { text: 'Asked for your approval', tone: 'quiet' };
  if (n.failed && (n.alert || n.repeat)) return { text: 'Failed', tone: 'failed' };
  return null;
}

function ToolCall({ call, index, outcome }: { outcome?: Outcome; call: Message; index: number }) {
  const [open, onToggle, card] = useCardOpen();
  const todos = useMemo(() => parseTodos(call.text), [call.text]);
  const label = outcomeLabel(outcome);
  // Tool calls only exist while the outer disclosure is open.
  return <details className="tool-activity-call" onToggle={onToggle} onClick={card.onClick}>
    <summary>Call {index + 1}{label && <span className="tool-call-outcome" data-tone={label.tone}> · {label.text}</span>}{todos ? ' · Task list' : ''}</summary>
    {open && <div ref={card.bodyRef}>{todos ? <TodoChecklist todos={todos} /> : <ToolOutput call={call} index={index} />}</div>}
  </details>;
}

function ToolOutput({ call, index }: { call: Message; index: number }) {
  return <ScrollArea orientation="both" viewportProps={{ style: { maxHeight: 240 }, 'aria-label': `Tool call ${index + 1} details` }}><>{call.toolTextBytes != null ? <ToolText key={call.toolTextHash} call={call} /> : <pre>{call.text}</pre>}</></ScrollArea>;
}

/** Launch retries found across the whole transcript: the commentary between tries puts them in different tool groups. */
export const RecoveredStartsContext = createContext<RecoveredStarts | undefined>(undefined);

/** The tries that did not start, kept as a closed diagnostic under the launch that did. */
function RecoveredAttempts({ attempts }: { attempts: readonly { key: string; error?: string }[] }) {
  return <details className="launch-recovered">
    <summary>Started after {attempts.length === 1 ? '1 attempt' : `${attempts.length} attempts`} that did not start</summary>
    <ol>{attempts.map(a => <li key={a.key}>{a.error && startReason(a.error)}</li>)}</ol>
  </details>;
}

// Closed disclosures must release their children, not merely hide thousands of DOM nodes.
export function ToolActivity({ messages, className, resultsOnly, notices, hideLaunches }: { notices?: Notices; resultsOnly?: boolean; /** Master Chief: a task that started shows no PROJECT TASK card (the chief's own link chip stays); one that failed to start still does. */ hideLaunches?: boolean; messages: readonly Message[]; className?: string }) {
  const [open, onToggle, card] = useCardOpen();
  const outcomes = useMemo(() => notices ?? toolNotices(messages), [notices, messages]);
  const started = useMemo(() => parseStartedTasks(messages), [messages]);
  const across = useContext(RecoveredStartsContext);
  const recovered = useMemo(() => across ?? recoveredStarts(messages), [across, messages]);
  const gmail = useMemo(() => parseGmailCards(messages), [messages]);
  const sentLater = useContext(SentDraftsContext);
  const sentHere = useMemo(() => parseSentDrafts(messages), [messages]);
  const sent = useMemo(() => new Set([...sentLater, ...sentHere]), [sentLater, sentHere]);
  return <>
    {(!resultsOnly || messages.some(m => {
      const notice = outcomes.get(m.id);
      return notice && !notice.quiet && !notice.declined && !(notice.held && !notice.alert) && (!started.some(task => task.key === notice.key && task.error) || /mcp error|tool call failed/i.test(m.text));
    })) && <details className={className ? `tool-activity ${className}` : 'tool-activity'} onToggle={onToggle} onClick={card.onClick}>
      <summary>Tool activity · {messages.length} {messages.length === 1 ? 'call' : 'calls'}</summary>
      {open && <div className="tool-activity-calls" ref={card.bodyRef}>
        {messages.map((call, index) => <ToolCall outcome={outcomes.get(call.id)} key={call.id} call={call} index={index} />)}
      </div>}
    </details>}
    {messages.map(m => {
      const notice = outcomes.get(m.id);
      if (notice?.pending && !notice.alert) return <div key={m.id} role="status" className="chief-operation-pending">{notice.pending}</div>;
      if (!notice?.alert || started.some(task => task.error && task.key === notice.key)) return null;
      return <div key={m.id} role="alert" className="chief-operation-error">{notice.alert}</div>;
    })}
    {gmail.length > 0 && <SentDraftsContext.Provider value={sent}><GmailCards specs={gmail} /></SentDraftsContext.Provider>}
    {started.map(task => {
      // Tries the chief made itself, then the one the host made good inside this very call.
      const attempts = [...(recovered.attempts.get(task.key) ?? []), ...(task.retried ? [{ key: `${task.key}-first`, error: task.retried }] : [])];
      return attempts.length ? <RecoveredAttempts key={`recovered-${task.key}`} attempts={attempts} /> : null;
    })}
    {started.map(task => (task.threadId || task.error) && !recovered.superseded.has(task.key) && !(hideLaunches && task.threadId && !task.error) ? <ThreadCard key={task.key} label="Project task" showModel pinnable={!!task.threadId && !task.error} threadId={task.threadId} projectId={task.projectId} titleHint={task.title ?? (task.threadId ? undefined : 'Task did not start')} error={task.error && startReason(task.error)} /> : null)}
  </>;
}
