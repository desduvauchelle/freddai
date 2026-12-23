// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { ANSWER_CARDS, arrivingCards, ENTER_LATCH_MS, enteringIds, MAX_LIVE_ENTRIES, PENDING_ECHO_MS, pruneLatch, rememberPending } from './transcript-enter';

const snap = (ids: string[], live = true, ever?: boolean) => ({ ids, live, ever });
const ids = (s: Set<string>) => [...s];

describe('enteringIds', () => {
  it('animates nothing on the first render', () => {
    expect(ids(enteringIds(null, snap(['a', 'b', 'c'])))).toEqual([]);
  });
  it('animates rows appended to the tail of a live transcript', () => {
    expect(ids(enteringIds(snap(['a', 'b']), snap(['a', 'b', 'c', 'd'])))).toEqual(['c', 'd']);
  });
  it('animates nothing when the previous snapshot was not live (cache to live), even when the first id is shared', () => {
    expect(ids(enteringIds(snap(['a', 'b'], false), snap(['a', 'b', 'c', 'd'], true)))).toEqual([]);
    expect(ids(enteringIds(snap(['a', 'b'], true), snap(['a', 'b', 'c'], false)))).toEqual([]);
  });
  it('keeps animating arrivals after a commit that was briefly not live (a stale window one render behind the thread)', () => {
    expect(ids(enteringIds(snap(['a', 'b'], false, true), snap(['a', 'b', 'c'], true)))).toEqual(['c']);
    expect(ids(enteringIds(snap(['a', 'b'], false, false), snap(['a', 'b', 'c'], true)))).toEqual([]);
  });
  it('animates nothing for a hydrated list that was empty', () => {
    expect(ids(enteringIds(snap([]), snap(['a', 'b'])))).toEqual([]);
  });
  it('animates nothing for history prepended above the old rows', () => {
    expect(ids(enteringIds(snap(['m5', 'm6']), snap(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])))).toEqual([]);
  });
  it('animates only the tail when a page is prepended and a reply arrives in the same commit', () => {
    expect(ids(enteringIds(snap(['m5', 'm6']), snap(['m3', 'm4', 'm5', 'm6', 'm7'])))).toEqual(['m7']);
  });
  it('animates nothing for rows inserted in the middle', () => {
    expect(ids(enteringIds(snap(['a', 'c']), snap(['a', 'b', 'c'])))).toEqual([]);
  });
  it('animates nothing when the windows share no row (a reset to the latest page)', () => {
    expect(ids(enteringIds(snap(['a', 'b']), snap(['x', 'y'])))).toEqual([]);
  });
  it('treats a bulk arrival as a reconcile, not a live arrival', () => {
    const many = Array.from({ length: MAX_LIVE_ENTRIES + 1 }, (_, i) => `n${i}`);
    expect(ids(enteringIds(snap(['a']), snap(['a', ...many])))).toEqual([]);
    expect(ids(enteringIds(snap(['a']), snap(['a', ...many.slice(0, MAX_LIVE_ENTRIES)]))).length).toBe(MAX_LIVE_ENTRIES);
  });
  it('a pending bubble that is replaced by its echo leaves the shared rows untouched', () => {
    expect(ids(enteringIds(snap(['a', 'pending-1']), snap(['a', 'b'])))).toEqual(['b']);
  });
  it('does not animate rows that were already there (streaming re-render)', () => {
    expect(ids(enteringIds(snap(['a', 'b']), snap(['a', 'b'])))).toEqual([]);
  });
});

describe('pruneLatch', () => {
  it('keeps entries until the latch time has passed', () => {
    const latch = new Map([['a', 1000], ['b', 1000 + ENTER_LATCH_MS - 1]]);
    expect(pruneLatch(latch, 1000 + ENTER_LATCH_MS)).toBe(false);
    expect([...latch.keys()]).toEqual(['a', 'b']);
    expect(pruneLatch(latch, 1000 + ENTER_LATCH_MS + 1)).toBe(true);
    expect([...latch.keys()]).toEqual(['b']);
  });
});

describe('arrivingCards', () => {
  const root = () => { const el = document.createElement('div'); el.innerHTML = '<article></article><fieldset id="p"></fieldset>'; return el; };
  it('returns nothing and remembers cards present before the transcript was armed', () => {
    const el = root(), seen = new WeakSet<Element>();
    expect(arrivingCards(el, seen, false)).toEqual([]);
    expect(arrivingCards(el, seen, true)).toEqual([]);
  });
  it('returns a card that mounts after arming, once', () => {
    const el = root(), seen = new WeakSet<Element>();
    arrivingCards(el, seen, false);
    const card = document.createElement('div'); card.className = 'proposal-questions'; el.append(card);
    expect(arrivingCards(el, seen, true)).toEqual([card]);
    expect(arrivingCards(el, seen, true)).toEqual([]);
  });
  it('ignores message rows', () => {
    expect(ANSWER_CARDS).toContain('fieldset');
    const el = root(), seen = new WeakSet<Element>();
    arrivingCards(el, seen, false);
    el.append(document.createElement('article'));
    expect(arrivingCards(el, seen, true)).toEqual([]);
  });
});

describe('rememberPending', () => {
  it('keeps a pending text for a while after it leaves, so a late host echo is recognised', () => {
    const first = rememberPending(undefined, ['hi'], 1000);
    const gone = rememberPending(first, [], 1500);
    expect(gone.has('hi')).toBe(true);
    expect(rememberPending(gone, [], 1000 + PENDING_ECHO_MS + 1).has('hi')).toBe(false);
  });
});
