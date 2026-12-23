import { useRef, useState } from 'react';
import { Button } from '@freddai/ui/components/button';
import { ComposerAgentPicker, type AssistantOption } from '../desktop/ComposerAgentPicker';
import type { AgentSelection, Model } from '../desktop/agent-selection';
import type { Message } from '../desktop/types';
import type { ModelConfiguration } from '../desktop/model-levels';
import { describeTurnError } from './turnError';

export function failedTurnMessage(messages: Message[]) {
  return [...messages].reverse().find(message => message.role === 'user' && (message.text.trim() || message.attachments?.length));
}

/** Recovery is explicit: keep the failed conversation and drafts, then retry here or start a fresh attempt. */
export function FailedTurnRecovery({ messages, options, initialAgent, initialSelection, native, disabled, modelConfiguration, loadModels, failedOn, error: turnError, retryUnavailableReason, onResend, onRetry, onDismiss }: {
  messages: Message[]; options: AssistantOption[]; initialAgent: string; initialSelection: AgentSelection;
  native: boolean; disabled?: boolean; modelConfiguration?: ModelConfiguration;
  loadModels?: (agent: string) => Promise<Model[]>;
  /** Connection and level the failed turn actually ran on, e.g. "Codex · RS · Smart". */
  failedOn?: string;
  /** The failed turn's stored error. A connected-services outage is not a model problem, so the card does not suggest another model for it. */
  error?: string | null;
  /** Why only a new thread is offered (shown when `onRetry` is absent). */
  retryUnavailableReason?: string;
  onResend: (message: Message, selection: AgentSelection, requestId: string) => Promise<void>;
  onRetry?: (message: Message, selection: AgentSelection, requestId: string) => Promise<void>;
  /** Mark the thread done and drop the failure. Rejections show inline; the caller also reports them. */
  onDismiss?: () => Promise<void>;
}) {
  const [selection, setSelection] = useState<AgentSelection>({ ...initialSelection, agent: initialAgent });
  const [sending, setSending] = useState<'' | 'retry' | 'resend' | 'dismiss'>(''), [error, setError] = useState('');
  const inFlight = useRef(false), request = useRef({ signature: '', id: '' });
  const message = failedTurnMessage(messages);
  const agent = options.find(option => option.id === selection.agent);
  if (!message) return null;
  const run = async (kind: 'retry' | 'resend' | 'dismiss', signature: string, call: (requestId: string) => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true; setSending(kind); setError('');
    if (request.current.signature !== signature) request.current = { signature, id: crypto.randomUUID() };
    try { await call(request.current.id); }
    catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    finally { inFlight.current = false; setSending(''); }
  };
  const servicesOutage = !!turnError && describeTurnError(turnError).kind === 'services';
  const reason = disabled ? (native ? 'Another action is still running.' : 'Only available in the desktop app.') : !agent ? 'Pick a connection to retry.' : '';
  return <section aria-label="Failed message recovery" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, marginBlock: 16 }}>
    <p style={{ flexBasis: '100%', margin: 0 }}>{servicesOutage ? (onRetry ? 'Your connection and model are fine. Retry here when you are ready. Nothing is lost: the conversation, attachments and your draft stay.' : 'Your connection and model are fine. Resend in a new thread when you are ready. Attachments are included.') : onRetry ? 'Pick a connection and model, then retry here. Nothing is lost: the conversation, attachments and your draft stay.' : 'Change model and resend in a new thread. Attachments are included.'}</p>
    {!onRetry && retryUnavailableReason && <p role="status" style={{ flexBasis: '100%', margin: 0, opacity: 0.7, fontSize: '0.875em' }}>{retryUnavailableReason}</p>}
    {failedOn && !servicesOutage && <p role="status" style={{ flexBasis: '100%', margin: 0 }}>Failed on {failedOn}.</p>}
    <ComposerAgentPicker options={options} agent={selection.agent || ''} account={agent?.account} provider={agent?.provider || agent?.account?.provider}
      onAgentChange={(agent, model) => setSelection({ agent, model, effort: 'default' })}
      native={native} modelConfiguration={modelConfiguration} value={selection} onChange={value => setSelection({ ...value, agent: selection.agent })}
      loadModels={loadModels ? () => loadModels(selection.agent || '') : undefined} disabled={disabled || !!sending}/>
    {onRetry && <Button disabled={disabled || !!sending || !agent}
      onClick={() => run('retry', JSON.stringify(['retry', message, selection]), id => onRetry(message, selection, id))}>{sending === 'retry' ? 'Retrying…' : 'Retry in this thread'}</Button>}
    <Button variant={onRetry ? 'outline' : undefined} disabled={disabled || !!sending || !agent}
      onClick={() => run('resend', JSON.stringify([message, selection]), id => onResend(message, selection, id))}>{sending === 'resend' ? 'Resending…' : 'Resend in new thread'}</Button>
    {onDismiss && <Button variant="ghost" disabled={disabled || !!sending} aria-label="Dismiss this error and mark the thread as done" title="Dismiss this error and mark the thread as done"
      onClick={() => run('dismiss', 'dismiss', () => onDismiss())}>{sending === 'dismiss' ? 'Dismissing…' : 'Dismiss'}</Button>}
    {reason && <p style={{ flexBasis: '100%', margin: 0, opacity: 0.7, fontSize: '0.875em' }}>{reason}</p>}
    {error && <p role="alert" style={{ flexBasis: '100%', margin: 0, color: 'var(--destructive, #b91c1c)' }}>{error}</p>}
  </section>;
}
