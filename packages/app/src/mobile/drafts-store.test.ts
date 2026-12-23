import { beforeEach, describe, expect, it } from 'vitest';
import { DRAFTS_KEY, applyNativeDraft, readDrafts, writeDrafts } from './drafts-store';
import { parseComposerDraft } from './native-shell';

describe('drafts store', () => {
  beforeEach(() => localStorage.clear());

  it('uses the bare key until the phone is paired', () => {
    writeDrafts({ a: 'hello' });
    expect(localStorage.getItem(DRAFTS_KEY)).toBe('{"a":"hello"}');
    expect(readDrafts()).toEqual({ a: 'hello' });
  });

  it('scopes drafts to the paired Mac', () => {
    localStorage.setItem('freddai.companion.outboxScope', 'mac-1');
    writeDrafts({ a: 'for mac one' });
    expect(localStorage.getItem(`${DRAFTS_KEY}.mac-1`)).toBe('{"a":"for mac one"}');
    expect(localStorage.getItem(DRAFTS_KEY)).toBeNull();
    localStorage.setItem('freddai.companion.outboxScope', 'mac-2');
    expect(readDrafts()).toEqual({});
  });

  it('moves the legacy unscoped value into the current scope once, then deletes it', () => {
    localStorage.setItem(DRAFTS_KEY, JSON.stringify({ a: 'old a', b: 'old b' }));
    localStorage.setItem('freddai.companion.outboxScope', 'mac-1');
    expect(readDrafts()).toEqual({ a: 'old a', b: 'old b' });
    expect(localStorage.getItem(DRAFTS_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem(`${DRAFTS_KEY}.mac-1`)!)).toEqual({ a: 'old a', b: 'old b' });
    // Re-pairing: the old Mac's drafts do not follow the phone.
    localStorage.setItem('freddai.companion.outboxScope', 'mac-2');
    expect(readDrafts()).toEqual({});
  });

  it('keeps scoped entries when both exist and ignores malformed storage', () => {
    localStorage.setItem('freddai.companion.outboxScope', 'mac-1');
    localStorage.setItem(DRAFTS_KEY, JSON.stringify({ a: 'legacy', b: 'legacy b' }));
    localStorage.setItem(`${DRAFTS_KEY}.mac-1`, JSON.stringify({ a: 'current' }));
    expect(readDrafts()).toEqual({ a: 'current', b: 'legacy b' });
    localStorage.setItem(`${DRAFTS_KEY}.mac-1`, '[1,2]');
    expect(readDrafts()).toEqual({});
    localStorage.setItem(`${DRAFTS_KEY}.mac-1`, '{bad');
    expect(readDrafts()).toEqual({});
  });
});

describe('native draft updates', () => {
  it('files text under the thread it was typed in', () => {
    const next = applyNativeDraft({ a: 'x' }, { thread: 'b', text: 'typed in b' });
    expect(next).toEqual({ a: 'x', b: 'typed in b' });
  });
  it('returns the same object when nothing changed (no re-render)', () => {
    const old = { a: 'x' };
    expect(applyNativeDraft(old, { thread: 'a', text: 'x' })).toBe(old);
    expect(applyNativeDraft(old, { thread: 'z', text: '' })).toBe(old);
  });
  it('clears a draft with empty text', () => {
    expect(applyNativeDraft({ a: 'x' }, { thread: 'a', text: '' })).toEqual({ a: '' });
  });
  it('parses the native payload and rejects malformed ones', () => {
    expect(parseComposerDraft({ thread: 't1', text: 'hi' })).toEqual({ thread: 't1', text: 'hi' });
    expect(parseComposerDraft({ thread: 't1', text: '' })).toEqual({ thread: 't1', text: '' });
    expect(parseComposerDraft({ thread: '', text: 'hi' })).toBeNull();
    expect(parseComposerDraft({ thread: 3, text: 'hi' })).toBeNull();
    expect(parseComposerDraft(undefined)).toBeNull();
  });

  it('does not persist drafts for omitted (private) keys and keeps what was stored before', () => {
    writeDrafts({ new: 'normal draft', a: 'keep' });
    writeDrafts({ new: 'private secret', a: 'keep', priv1: 'private reply' }, ['new', 'priv1']);
    expect(readDrafts()).toEqual({ new: 'normal draft', a: 'keep' });
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain('secret');
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain('private reply');
  });
});
