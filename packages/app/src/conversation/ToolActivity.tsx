import { useMemo } from 'react';
import { useCardOpen } from './useCardOpen';
import { ScrollArea } from '@freddai/ui/components/scroll-area';
import type { Message } from '../desktop/types';
import { parseTodos } from './todos';
import { TodoChecklist } from './TodoList';
import { ToolText } from './ToolText';
import { ThreadCard } from './ThreadCard';
import { parseStartedTasks } from './startTask';
import { parseGmailCards, parseSentDrafts } from './gmailCardData';
import { GmailCards, SentDraftsContext } from './GmailCards';
import { plainFailure, toolNotices, type Notices } from './toolNotices';
import { useContext } from 'react';

type Outcome = { recovered?: boolean; failed?: boolean; quiet?: boolean; declined?: boolean; alert?: string; /** Same failure as an earlier call of the turn: its red line is merged into that one. */ repeat?: boolean };

// One label per call: the two proven-retry mechanisms keep "Recovered"; calls the agent worked around say so quietly.
function outcomeLabel(n?: Outcome) {
  if (!n) return null;
  if (n.recovered) return { text: 'Recovered', tone: 'quiet' };
  if (n.declined) return { text: 'Declined', tone: 'quiet' };
  if (n.quiet) return { text: 'Failed, then recovered', tone: 'quiet' };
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

// Closed disclosures must release their children, not merely hide thousands of DOM nodes.
export function ToolActivity({ messages, className, resultsOnly, notices, hideLaunches }: { notices?: Notices; resultsOnly?: boolean; /** Master Chief: a task that started shows no PROJECT TASK card (the chief's own link chip stays); one that failed to start still does. */ hideLaunches?: boolean; messages: readonly Message[]; className?: string }) {
  const [open, onToggle, card] = useCardOpen();
  const outcomes = useMemo(() => notices ?? toolNotices(messages), [notices, messages]);
  const started = useMemo(() => parseStartedTasks(messages), [messages]);
  const gmail = useMemo(() => parseGmailCards(messages), [messages]);
  const sentLater = useContext(SentDraftsContext);
  const sentHere = useMemo(() => parseSentDrafts(messages), [messages]);
  const sent = useMemo(() => new Set([...sentLater, ...sentHere]), [sentLater, sentHere]);
  return <>
    {(!resultsOnly || messages.some(m => {
      const notice = outcomes.get(m.id);
      return notice && !notice.quiet && !notice.declined && (!started.some(task => task.key === notice.key && task.error) || /mcp error|tool call failed/i.test(m.text));
    })) && <details className={className ? `tool-activity ${className}` : 'tool-activity'} onToggle={onToggle} onClick={card.onClick}>
      <summary>Tool activity · {messages.length} {messages.length === 1 ? 'call' : 'calls'}</summary>
      {open && <div className="tool-activity-calls" ref={card.bodyRef}>
        {messages.map((call, index) => <ToolCall outcome={outcomes.get(call.id)} key={call.id} call={call} index={index} />)}
      </div>}
    </details>}
    {messages.map(m => {
      const notice = outcomes.get(m.id);
      if (!notice?.alert || started.some(task => task.error && task.key === notice.key)) return null;
      return <div key={m.id} role="alert" className="chief-operation-error">{notice.alert}</div>;
    })}
    {gmail.length > 0 && <SentDraftsContext.Provider value={sent}><GmailCards specs={gmail} /></SentDraftsContext.Provider>}
    {started.map(task => (task.threadId || task.error) && !(hideLaunches && task.threadId && !task.error) ? <ThreadCard key={task.key} label="Project task" showModel pinnable={!!task.threadId && !task.error} threadId={task.threadId} projectId={task.projectId} titleHint={task.title ?? (task.threadId ? undefined : 'Task did not start')} error={task.error && /mcp|tool call|[{}\n]|error:|exception/i.test(task.error) ? plainFailure('freddai_start_task', task.error) : task.error} /> : null)}
  </>;
}
