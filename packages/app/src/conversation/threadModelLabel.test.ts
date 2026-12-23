import { describe, expect, it } from 'vitest';
import { threadModelLabel } from './threadModelLabel';

const accounts = [{ id: 'a', name: 'RS Luc', provider: 'claude' }, { id: 'b', name: 'LC', provider: 'codex' }];

describe('threadModelLabel', () => {
  it('names a preset by its level, like the composer pill', () => {
    expect(threadModelLabel({ accountId: 'a', provider: 'claude', options: { model: 'freddai-level:smart', effort: 'default' } }, accounts)).toBe('Claude · RS Luc · Smart');
    expect(threadModelLabel({ accountId: 'b', provider: 'codex', options: { model: 'freddai-level:fast' } }, accounts)).toBe('Codex · LC · Fast');
  });
  it('shows effort without leaking the raw model id', () => {
    expect(threadModelLabel({ accountId: 'a', options: { model: 'claude-opus-4', effort: 'high' } }, accounts)).toBe('Claude · RS Luc · High');
  });
  it('is unknown without options, or without any provider or account', () => {
    expect(threadModelLabel({ accountId: 'a', provider: 'claude' }, accounts)).toBeUndefined();
    expect(threadModelLabel({ accountId: 'a', provider: 'claude', options: null }, accounts)).toBeUndefined();
    expect(threadModelLabel({ accountId: 'gone', options: { model: 'freddai-level:smart' } }, accounts)).toBeUndefined();
    expect(threadModelLabel({ options: { model: 'freddai-level:smart' } }, [])).toBeUndefined();
  });
  it('falls back to the provider name when the account is not listed', () => {
    expect(threadModelLabel({ accountId: 'gone', provider: 'codex', options: { model: 'freddai-level:smart' } }, accounts)).toBe('Codex · Smart');
  });
  it('uses only its inputs: another account in the list never leaks in', () => {
    expect(threadModelLabel({ accountId: 'b', provider: 'codex', options: { model: 'freddai-level:smart' } }, [accounts[0]])).toBe('Codex · Smart');
  });
});
