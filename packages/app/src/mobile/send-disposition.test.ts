import { describe, expect, it } from 'vitest';
import { countUnreflected, sendDisposition } from './send-disposition';

describe('sendDisposition', () => {
  it('idle with nothing queued is a bubble', () => expect(sendDisposition({ status: 'completed', queued: 0, unreflectedLocal: 0 })).toBe('bubble'));
  it.each(['starting', 'running', 'waiting'])('%s goes to the queue', status => expect(sendDisposition({ status })).toBe('queue'));
  it('queue content allows an idle send', () => expect(sendDisposition({ status: 'completed', queued: 1 })).toBe('bubble'));
  it('paused queue allows an idle send', () => expect(sendDisposition({ status: 'completed', queuePaused: true })).toBe('bubble'));
  it('queue error allows an idle send', () => expect(sendDisposition({ status: 'completed', queueError: 'x' })).toBe('bubble'));
  it('an unacknowledged local message allows an idle send', () => {
    const local = [{ thread: 't', prompt: 'a', ordinal: 1 }];
    expect(sendDisposition({ status: 'completed', unreflectedLocal: countUnreflected(local, 't', []) })).toBe('bubble');
  });
  it('an acknowledged but unreflected local message still allows an idle send', () => {
    const local = [{ thread: 't', prompt: 'a', ordinal: 1, acknowledged: true }];
    expect(sendDisposition({ status: 'completed', queued: 0, unreflectedLocal: countUnreflected(local, 't', [{ role: 'assistant', text: 'a' }]) })).toBe('bubble');
  });
  it('a local message the transcript reflects no longer counts', () => {
    const local = [{ thread: 't', prompt: 'a', ordinal: 1 }];
    expect(countUnreflected(local, 't', [{ role: 'user', text: 'a' }])).toBe(0);
    expect(countUnreflected(local, 'other', [])).toBe(0);
  });
  it('repeated identical prompts need one transcript echo per ordinal', () => {
    expect(countUnreflected([{ thread: 't', prompt: 'a', ordinal: 2 }], 't', [{ role: 'user', text: 'a' }])).toBe(1);
  });
  it('uses delivery receipts when the sent message is outside the loaded page', () => {
    const local = [{ id: 'sent', thread: 't', prompt: 'repeat', ordinal: 3 }];
    expect(countUnreflected(local, 't', [], ['phone:sent'])).toBe(0);
    expect(countUnreflected(local, 't', [{ role: 'user', text: 'repeat' }], [])).toBe(1);
  });
  it('a new thread is always a bubble', () => expect(sendDisposition({ isNewThread: true, status: 'running', queued: 3 })).toBe('bubble'));
});
