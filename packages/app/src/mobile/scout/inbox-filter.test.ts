import { describe, expect, it } from 'vitest';
import { chipLabel, inboxNameOfSource } from './inbox-filter';
import type { Source } from '../../desktop/scout/types';

const src = (id: string, account: string, over: Partial<Source> = {}): Source => ({ id, kind: 'gmail', account, label: `Gmail · ${account}`, syncState: 'live', paused: false, ...over } as Source);

describe('phone inbox names', () => {
  it('chips show a nickname as is and an address as its local part', () => {
    const options = [{ name: 'Work' }, { name: 'denis@home.example' }, { name: 'sam@x.example' }];
    expect(options.map(o => chipLabel(o, options))).toEqual(['Work', 'denis', 'sam']);
  });
  it('chips keep the whole address when two inboxes share a local part', () => {
    const options = [{ name: 'denis@home.example' }, { name: 'denis@work.example' }, { name: 'sam@x.example' }];
    expect(options.map(o => chipLabel(o, options))).toEqual(['denis@home.example', 'denis@work.example', 'sam']);
  });
  it('names the inbox of a row from its source, also when that source is Off, and not for an unknown one', () => {
    const sources = [src('a', 'denis@home.example', { nickname: 'Home' }), src('b', 'x@old.example', { paused: true })];
    expect(inboxNameOfSource(sources, 'a')).toBe('Home');
    expect(inboxNameOfSource(sources, 'b')).toBe('x@old.example');
    expect(inboxNameOfSource(sources, 'zzz')).toBeUndefined();
    expect(inboxNameOfSource(sources, undefined)).toBeUndefined();
  });
});
