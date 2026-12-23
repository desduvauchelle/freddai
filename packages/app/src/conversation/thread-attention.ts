import { isCarriedOver } from '../desktop/types';
/** Only surface states that call for attention in a conversation header. */
export function threadAttention(thread?: { status: string; pending?: unknown; error?: string | null }, queueError?: string | null, pauseReason?: string | null) {
  if (!thread) return '';
  if (isCarriedOver(thread.pending)) return 'Needs you';
  if (thread.status === 'failed') return 'Failed';
  if (thread.status === 'interrupted') return 'Interrupted';
  // A message held until an agent has usage again is waiting, not broken; the queue says why.
  if (thread.error || (queueError && pauseReason !== 'usage_wait')) return 'Error';
  if (thread.pending || thread.status === 'waiting') return 'Needs you';
  return '';
}
