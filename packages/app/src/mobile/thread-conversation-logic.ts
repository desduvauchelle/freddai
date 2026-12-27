// Pure helpers behind a thread conversation. MobileApp's full-screen conversation and the embedded ThreadConversation
// (board chat on iPad / phone) both build their view and their replies from these, so the two cannot drift apart.
import type { AgentSelection } from '../desktop/agent-selection';
import type { PermissionMode } from '../desktop/types';
import { hostPermission } from '../permission-picks';
import type { PendingOutgoing } from '../conversation/ThreadTranscript';
import type { CompanionClient, CompanionThread, ComposerOptions } from './companion';
import { supportsPermissions } from './native-home';
import { queuedStatus, type Outgoing } from './outbox';

const emptyPendingMessages: CompanionThread['messages'] = [];

/**
 * The thread as the screen shows it: the host snapshot of `id` (or a stub while only the phone knows it), with any
 * reply that starts an idle turn shown as `starting` until the host echoes it, instead of flashing Completed / Up next.
 */
export function deriveThreadTask(threads: readonly CompanionThread[], outgoing: readonly Outgoing[], id: string) {
  const pendingMessages = outgoing.filter(m => m.thread === id);
  const snapshotTask: CompanionThread | undefined = threads.find(t => t.id === id) || (pendingMessages.length ? {
    id, project: pendingMessages[0].project, title: pendingMessages[0].prompt,
    status: 'starting', updated: 0, messages: emptyPendingMessages, canReply: false, queued: 0, error: null,
  } : undefined);
  const startingMessages = pendingMessages.filter(m => !m.blocked && m.startsTurn &&
    (snapshotTask?.deliveredRequests ? !snapshotTask.deliveredRequests.includes(`phone:${m.id}`) : (snapshotTask?.messages.filter(item => item.role === 'user' && item.text === m.prompt).length || 0) < m.ordinal));
  const task: CompanionThread | undefined = snapshotTask && startingMessages.length && !snapshotTask.pending &&
    !snapshotTask.queuePaused && !snapshotTask.queueError &&
    (startingMessages.some(m => !m.acknowledged) || !['failed', 'interrupted'].includes(snapshotTask.status))
    ? { ...snapshotTask, status: ['running', 'waiting'].includes(snapshotTask.status) ? snapshotTask.status : 'starting',
        queue: snapshotTask.queue?.filter(item => !startingMessages.some(m => `phone:${m.id}` === item.id)),
        queued: Math.max(0, snapshotTask.queued - (snapshotTask.queue?.filter(item => startingMessages.some(m => `phone:${m.id}` === item.id)).length || 0)) }
    : snapshotTask;
  return { pendingMessages, snapshotTask, startingMessages, task };
}

/** The "Up next" rows: the host queue plus phone-side replies the host has not taken yet. */
export function threadQueue(task: CompanionThread | undefined, pendingMessages: readonly Outgoing[]) {
  const localQueue = pendingMessages.filter(message => !message.startsTurn &&
    !task?.queue?.some(item => item.id === `phone:${message.id}`) &&
    (task?.messages.filter(item => item.role === 'user' && item.text === message.prompt).length || 0) < message.ordinal);
  const queueMessages = [...(task?.queue || []), ...localQueue.map(message => ({
    id: `phone:${message.id}`, prompt: message.prompt, attachments: message.attachments.length,
  }))];
  return { localQueue, queueMessages, pendingQueueIds: new Set(localQueue.map(message => `phone:${message.id}`)) };
}

/** Unsent / unechoed messages as transcript bubbles. */
export function outgoingPreview(messages: readonly Outgoing[], task: CompanionThread | undefined, connected: boolean): PendingOutgoing[] {
  return messages.filter(message => (!message.thread || message.startsTurn) &&
    (task?.messages.filter(m => m.role === 'user' && m.text === message.prompt).length || 0) < message.ordinal &&
    !task?.queue?.some(item => item.id === `phone:${message.id}`)).map(message =>
    ({ id: message.id, text: message.prompt, attachments: message.attachments, status: message.blocked ? `Not sent · ${message.deliveryError}` : message.acknowledged ? undefined : message.uploadStatus || (message.deliveryError || !connected ? queuedStatus(message, connected, Date.now()) : undefined), sending: !message.acknowledged && !message.blocked, quotes: message.options?.quote ? [message.options.quote] : undefined }));
}

/** The n-th time this exact text was sent to the thread (host echoes plus unechoed local sends), so each send is matched to its own echo. */
export function nextOrdinal(task: CompanionThread | undefined, outgoing: readonly Outgoing[], thread: string, prompt: string): number {
  const matching = task?.messages.filter(m => m.role === 'user' && m.text === prompt).length || 0;
  return Math.max(matching, ...outgoing.filter(m => m.thread === thread && m.prompt === prompt).map(m => m.ordinal)) + 1;
}

/** The model / effort / speed a thread currently runs with, as the composer's selection. */
export function threadSelection(task: CompanionThread | undefined): AgentSelection {
  return { model: task?.options?.model || '', effort: task?.options?.effort || 'default', speed: task?.options?.speed === 'fast' ? 'fast' : undefined };
}
/** The thread's saved connection no longer exists on the Mac (its account was removed). An unknown account list is not "missing". */
export function threadAgentMissing(task: CompanionThread | undefined, assistants: readonly { id: string }[] | undefined): boolean {
  return !!task?.agent && !!assistants && !assistants.some(a => a.id === task.agent);
}
/** What the app truly knows about whether a thread takes replies. A row the Mac did not load (`messagesLoaded:false`) or a disk copy without a saved `canReply` says nothing: unknown is never "closed". */
export type ReplyState = 'open' | 'closed' | 'unknown';
export function threadReplyState(task: (CompanionThread & { fromCache?: boolean; canReplyKnown?: boolean }) | undefined): ReplyState {
  if (!task || task.messagesLoaded === false) return 'unknown';
  if (task.fromCache && task.canReplyKnown !== true) return 'unknown';
  return task.canReply ? 'open' : 'closed';
}
/** A transcript on screen that the Mac has not confirmed yet: read from disk, or held from before the Mac last sent the thread unloaded. */
export const threadNotLive = (task: (CompanionThread & { fromCache?: boolean; stale?: boolean }) | undefined): boolean => !!task && (task.fromCache === true || task.stale === true);

/** Whether a reply can be sent: the host's own answer, or, for a thread whose connection was removed, once a replacement is chosen (the reply carries it and the host hands the thread over). */
export function threadCanReply(task: CompanionThread | undefined, replacementChosen: boolean): boolean {
  if (!task) return false;
  if (task.canReply) return true;
  // Older hosts do not send canSwitchAgent: a loaded thread with no pending request is assumed resumable, and the host still refuses loudly if it is not.
  return replacementChosen && (task.canSwitchAgent ?? (!task.pending && task.messagesLoaded !== false));
}
/** The mode the owner chose for the thread; Full access the host holds (the agent cannot give it now) is still the choice. */
export function threadPermission(task: CompanionThread | undefined): PermissionMode { return hostPermission(task?.options); }

/** The options every reply carries to the host. */
/** `permission`: the new thread's mode, or on a reply only a pick the Mac has not received (`replyPermission`); never the mode merely displayed. */
/** `ownerPick`: the model was picked for a Master Chief / manager chat, so it wins over the level fixed in Settings. */
export function composerOptions(selection: AgentSelection, permission: PermissionMode | undefined, provider: string | undefined, ownerPick = false): ComposerOptions {
  return { agent: selection.agent, model: selection.model.trim() || null, effort: selection.effort === 'default' ? null : selection.effort, speed: selection.speed === 'fast' ? 'fast' : null, permission_mode: supportsPermissions(provider) ? permission : undefined, update_agent_controls: true, ...(ownerPick && { call_model_override: true }) };
}

/** Answers the thread's pending approval / question. */
export function respondToRequest(client: CompanionClient, task: CompanionThread, allow: boolean, answers: Record<string, unknown>, scope?: 'session') {
  if (!task.pending) return Promise.reject(new Error('There is nothing waiting for a decision.'));
  return client.respond({ thread: task.id, requestId: JSON.stringify(task.pending.request_id ?? task.pending.id), allow, answers, scope });
}

/** Builds the Outgoing for a reply to an existing thread. `startsTurn` comes from the app's send classifier. */
export function buildReply(input: { task: CompanionThread; outgoing: readonly Outgoing[]; id: string; prompt: string; startsTurn: boolean; options: ComposerOptions; assistant?: string; attachments?: Outgoing['attachments'] }): Outgoing {
  const { task, outgoing, id, prompt, startsTurn, options, assistant, attachments = [] } = input;
  return { id, thread: task.id, project: task.project, prompt, ordinal: nextOrdinal(task, outgoing, task.id, prompt), startsTurn, acknowledged: false, attachments, assistant, options };
}
