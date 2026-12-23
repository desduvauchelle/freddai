import { describe, expect, it } from 'vitest';
import { THREAD_LOADING_REASON, pillUnavailableReason, threadCallBlockedReason } from './call-guard';

const base = { foreground: true, connected: true, hasTranscribe: true };

describe('threadCallBlockedReason', () => {
  it('allows a loaded, repliable thread', () => expect(threadCallBlockedReason({ ...base, thread: { canReply: true, messagesLoaded: true } })).toBe(''));
  it('checks loading before canReply: a stub row is "still loading", not "cannot be replied to"', () => {
    expect(threadCallBlockedReason({ ...base, thread: { canReply: false, messagesLoaded: false } })).toBe(THREAD_LOADING_REASON);
  });
  it('refuses a loaded row with canReply false', () => expect(threadCallBlockedReason({ ...base, thread: { canReply: false, messagesLoaded: true } })).toBe('this thread cannot be replied to'));
  it('refuses when offline, backgrounded, not ready or without transcription', () => {
    expect(threadCallBlockedReason({ ...base, connected: false, thread: { canReply: true } })).toBe('not connected to your Mac');
    expect(threadCallBlockedReason({ ...base, foreground: false })).toBe('open a conversation to start a call');
    expect(threadCallBlockedReason({ ...base, ready: false })).toContain('choose a project');
    expect(threadCallBlockedReason({ ...base, ready: true })).toBe('');
    expect(threadCallBlockedReason({ ...base, hasTranscribe: false, thread: { canReply: true } })).toContain('voice transcription');
  });
});

describe('pillUnavailableReason', () => {
  it('is null when startable or merely loading, the reason otherwise', () => {
    expect(pillUnavailableReason('')).toBeNull();
    expect(pillUnavailableReason(THREAD_LOADING_REASON)).toBeNull();
    expect(pillUnavailableReason('not connected to your Mac')).toBe('not connected to your Mac');
  });
});
