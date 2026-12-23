import { describe, expect, it } from 'vitest';
import { threadAttention } from './thread-attention';

describe('conversation header attention', () => {
  it.each(['done', 'idle', 'running', 'queued', 'starting'])('keeps %s quiet', status => {
    expect(threadAttention({ status })).toBe('');
  });

  it('keeps the reason visible when a thread needs help', () => {
    expect(threadAttention({ status: 'failed', error: 'Request failed' })).toBe('Failed');
    expect(threadAttention({ status: 'interrupted' })).toBe('Interrupted');
    expect(threadAttention({ status: 'waiting' })).toBe('Needs you');
    expect(threadAttention({ status: 'running', pending: {} })).toBe('Needs you');
    expect(threadAttention({ status: 'idle', error: 'Delivery failed' })).toBe('Error');
    expect(threadAttention({ status: 'idle' }, 'Queue failed')).toBe('Error');
    expect(threadAttention({ status: 'idle' }, 'Waiting for usage: …', 'usage_wait')).toBe('');
    expect(threadAttention({ status: 'failed' }, 'Waiting for usage: …', 'usage_wait')).toBe('Failed');
  });

  it('treats a request carried over a restart as needing the user, not as a plain interruption', () => {
    expect(threadAttention({ status: 'interrupted', pending: { freddai: { carried_over: { at: 1 } } }, error: 'Freddai restarted' })).toBe('Needs you');
  });
});
