import { describe, expect, it } from 'vitest';
import type { CompanionThread } from './companion';
import { threadAgentMissing, threadCanReply } from './thread-conversation-logic';

const thread = (extra: Partial<CompanionThread> = {}): CompanionThread => ({ id: 't', project: 'p', title: 'T', status: 'done', updated: 0, messages: [], canReply: false, queued: 0, error: null, agent: 'removed', ...extra });
const assistants = [{ id: 'a' }, { id: 'b' }];

describe('a thread whose connection was removed', () => {
  it('is missing only when the Mac lists accounts and none is the thread\'s', () => {
    expect(threadAgentMissing(thread(), assistants)).toBe(true);
    expect(threadAgentMissing(thread({ agent: 'a' }), assistants)).toBe(false);
    expect(threadAgentMissing(thread(), undefined)).toBe(false);
    expect(threadAgentMissing(thread({ agent: undefined }), assistants)).toBe(false);
    expect(threadAgentMissing(undefined, assistants)).toBe(false);
  });
  it('takes a reply only once a replacement is chosen and the host says the thread can be handed over', () => {
    expect(threadCanReply(thread({ canSwitchAgent: true }), false)).toBe(false);
    expect(threadCanReply(thread({ canSwitchAgent: true }), true)).toBe(true);
    expect(threadCanReply(thread({ canSwitchAgent: false }), true)).toBe(false);
  });
  it('on an older host (no canSwitchAgent) allows the reply unless a request is pending or the transcript is not loaded', () => {
    expect(threadCanReply(thread(), true)).toBe(true);
    expect(threadCanReply(thread({ pending: {} as CompanionThread['pending'] }), true)).toBe(false);
    expect(threadCanReply(thread({ messagesLoaded: false }), true)).toBe(false);
  });
  it('keeps the host\'s answer for ordinary threads', () => {
    expect(threadCanReply(thread({ agent: 'a', canReply: true }), false)).toBe(true);
    expect(threadCanReply(thread({ agent: 'a', canReply: false }), false)).toBe(false);
    expect(threadCanReply(undefined, true)).toBe(false);
  });
});
