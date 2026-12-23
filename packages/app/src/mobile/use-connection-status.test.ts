import { describe, expect, it } from 'vitest';
import { initialConnectionStatus, onAttempt, onSuccess } from './connection-status';
import { sameVisibleStatus } from './use-connection-status';

describe('sameVisibleStatus', () => {
  it('ignores the timestamps that move on every healthy poll', () => {
    const ok = onSuccess(initialConnectionStatus, 1000).status;
    expect(sameVisibleStatus(ok, { ...ok, lastOkAt: 2000, lastAttemptAt: 1999 })).toBe(true);
    expect(sameVisibleStatus(ok, onAttempt(ok, 'poll', 5000))).toBe(true);
  });
  it('sees every field the UI renders', () => {
    const ok = onSuccess(initialConnectionStatus, 1000).status;
    for (const change of [{ state: 'down' as const }, { failureCount: 1 }, { error: 'x' }, { checking: true }, { manualResult: 'ok' as const }, { attemptReason: 'manual' as const }, { firstFailureAt: 5 }, { kind: 'network' as const }]) {
      expect(sameVisibleStatus(ok, { ...ok, ...change })).toBe(false);
    }
  });
});
