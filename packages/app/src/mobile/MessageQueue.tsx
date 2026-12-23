import { MessageQueue as SharedMessageQueue } from '../desktop/MessageQueue';
import type { CompanionThread } from './companion';

type QueueAction = 'edit' | 'delete' | 'steer' | 'interrupt' | 'resume';
export function MessageQueue({ messages, paused, pauseReason, error, active = false, disabled, pendingIds, onAction }: {
  messages: NonNullable<CompanionThread['queue']>; paused?: boolean; pauseReason?: string | null; error?: string | null;
  active?: boolean; disabled: boolean; pendingIds?: ReadonlySet<string>;
  onAction: (action: QueueAction, message?: string, prompt?: string) => Promise<unknown> | void;
}) {
  return <SharedMessageQueue queue={{ session: '', paused: !!paused, pause_reason: pauseReason ?? null, error: error ?? null,
    messages: messages.map(message => ({ id: message.id, prompt: message.prompt || 'Attachment', options: {}, ...(message.dispatch && { dispatch: message.dispatch }) })) }}
    active={active} canSteer disabled={disabled} offline={disabled} pendingIds={pendingIds}
    onAction={(action, message, prompt) => onAction(action as QueueAction, message, prompt)}/>;
}
