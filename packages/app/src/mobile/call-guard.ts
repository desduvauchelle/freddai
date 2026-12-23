/** The one rule for "can a thread call start right now". CompanionCall's start guard and the native pill's availability both use it, so they cannot disagree. */
export const THREAD_LOADING_REASON = 'this thread is still loading';

export type ThreadCallGuardInput = {
  foreground: boolean; connected: boolean;
  thread?: { canReply?: boolean; messagesLoaded?: boolean } | null;
  /** A new thread's project and agent are ready on the Mac. */
  ready?: boolean; hasTranscribe: boolean;
};

/** Empty string when a call can start. A thread row still loading is checked BEFORE canReply: the host's not-yet-loaded stub row carries `canReply: false`, which must not read as a refusal. */
export function threadCallBlockedReason({ foreground, connected, thread, ready, hasTranscribe }: ThreadCallGuardInput): string {
  if (!foreground) return 'open a conversation to start a call';
  if (!connected) return 'not connected to your Mac';
  if (thread && thread.messagesLoaded === false) return THREAD_LOADING_REASON;
  if (thread && !thread.canReply) return 'this thread cannot be replied to';
  if (!thread && !ready) return 'choose a project and coding agent that are ready on your Mac first';
  if (!hasTranscribe) return 'voice transcription is not available from your Mac (enable voice on your Mac)';
  return '';
}

/** What the native pill shows as unavailable: a start that merely waits for the thread to load is available. */
export function pillUnavailableReason(blockedReason: string): string | null {
  return !blockedReason || blockedReason === THREAD_LOADING_REASON ? null : blockedReason;
}
