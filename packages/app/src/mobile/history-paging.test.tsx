import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFixtureClient } from './fixture-client';
import { MobileApp } from './MobileApp';
import { ThreadConversation, type ThreadConversationServices } from './ThreadConversation';
import type { CompanionClient, CompanionSnapshot, CompanionThread } from './companion';
import type { Message } from '../desktop/types';

// "Load older messages" repeated about 50 times on one scroll (iPhone, 2026-12-24). These mount the real screens and count `history` requests.
vi.mock('../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));

const tick = (ms = 0) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
const line = (n: number): Message => ({ id: `L${n}`, role: n % 2 ? 'user' : 'assistant', origin: n % 2 ? 'user' : undefined, text: `row ${n} end` } as Message);
const hidden = (n: number): Message => ({ id: `L${n}`, role: 'tool', text: '{}' } as Message);
const PAGE = 60;
type Store = { all: Message[]; client: { history: ReturnType<typeof vi.fn> }; delay: number; inFlight: number; overlap: number };
/** A fake Mac: newest 40 in the window, older ones 60 at a time. */
function store(all: Message[], delay = 0): Store {
  const s: Store = { all, delay, inFlight: 0, overlap: 0, client: { history: vi.fn(async (_id: string, before: string) => {
    s.overlap = Math.max(s.overlap, ++s.inFlight);
    try {
      if (s.delay) await new Promise(r => setTimeout(r, s.delay));
      const end = all.findIndex(m => m.id === before), start = Math.max(0, end - PAGE);
      return { messages: all.slice(start, end), before: start > 0 ? all[start].id : null };
    } finally { s.inFlight--; }
  }) } };
  return s;
}
const windowed = (s: Store) => { const start = Math.max(0, s.all.length - 40); return { messages: s.all.slice(start), historyBefore: start ? s.all[start].id : null }; };
/** jsdom has no layout: every drawn line is 100 px tall, the screen is 700 px. */
const drawn = (el: Element) => (el.textContent?.match(/row \d+ end/g) ?? []).length;
let layout: { mockRestore(): void }[] = [];
beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never; HTMLElement.prototype.scrollTo ??= () => {};
  window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never;
});
beforeEach(() => {
  localStorage.clear(); vi.spyOn(console, 'info').mockImplementation(() => {});
  layout = [vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(700),
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) { return Math.max(700, drawn(this) * 100); })];
});
afterEach(() => { cleanup(); layout.forEach(l => l.mockRestore()); vi.restoreAllMocks(); });

async function openThread(s: Store) {
  const thread = { id: 't1', project: 'p1', title: 'T', status: 'done', updated: 1, canReply: true, queued: 0, error: null, provider: 'claude', ...windowed(s) } as CompanionThread;
  const services = { outgoing: [], enqueue() {}, classify: () => true, refresh() {}, composer: () => ({ provider: 'claude', permission: 'ask', selection: { model: '', effort: 'default' }, agent: 'a1', agentOptions: [], nativeModels: false, onPermissionChange() {}, onAgentChange() {}, onSelectionChange() {}, files: [], onRemoveFile() {}, onAttach() {}, onPasteFiles() {}, attachDisabled: false, staging: false, controlsDisabled: false, clearFiles() {}, canReply: true }) } as unknown as ThreadConversationServices;
  const data = { projects: [{ id: 'p1', name: 'P', canStart: true }], threads: [thread] } as unknown as CompanionSnapshot;
  render(<ThreadConversation threadId="t1" client={s.client as unknown as CompanionClient} data={data} connected services={services} />);
  await tick(20);
  return document.querySelector('.thread-conversation-scroll') as HTMLElement;
}
async function openChief(s: Store) {
  const base = createFixtureClient();
  const client = { ...base, history: s.client.history, snapshot: async (...args: Parameters<typeof base.snapshot>) => {
    const snap = await base.snapshot(...args);
    return { ...snap, threads: snap.threads.map(t => t.id === 'cmd1' ? { ...t, pending: null, ...windowed(s) } : t) };
  } } as CompanionClient;
  render(<MobileApp client={client} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Master Chief' }));
  const button = await screen.findByRole('button', { name: /Load(ing)? older messages/ });
  await tick(50);
  return button.closest('[data-slot="scroll-area-viewport"]') as HTMLElement;
}
const touch = (el: HTMLElement) => { fireEvent.touchStart(el); };
/** One finger flick: a touch, then `events` scroll events that end within 160 px of the top. `momentum`: WebKit keeps its own offset and overrides ours. */
async function flick(el: HTMLElement, { events = 50, momentum = false, gap = 4 } = {}) {
  touch(el);
  let top = 162;
  for (let i = 0; i < events; i++) {
    // The prepend moved the reader down with the content: a scroll goes on from there. Momentum does not: WebKit goes on from its own offset.
    top = Math.max(0, (i > 0 && !momentum && el.scrollTop > top ? el.scrollTop : top) - 3);
    el.scrollTop = top;
    await act(async () => { fireEvent.scroll(el); await new Promise(r => setTimeout(r, gap)); });
  }
  await tick(120);
}
const plain = Array.from({ length: 6000 }, (_, i) => line(i));
/** The newest 40 lines are drawn; everything older is rows Master Chief hides. */
const mostlyHidden = Array.from({ length: 6000 }, (_, i) => i < 5960 ? hidden(i) : line(i));

const calls = (s: Store) => s.client.history.mock.calls.length;
const loadButton = () => document.querySelector('.companion-history-load') as HTMLButtonElement | null;

// Counts on the code before the fix, same harness: momentum 22-25 / 16-23 requests, hidden pages 18 / 13 (Master Chief / shared thread).
describe.each([['Master Chief (MobileApp)', openChief], ['shared thread (ThreadConversation)', openThread]] as const)('%s', (_name, open) => {
  it.each([['the reader is anchored', false], ['momentum overrides the anchor', true]])('a burst of 50 scroll events asks for one page (%s)', async (_label, momentum) => {
    const s = store(plain), el = await open(s);
    expect(calls(s)).toBe(0);
    await flick(el, { momentum });
    expect(calls(s)).toBe(1);
  });
  it('a burst over pages that draw nothing is one bounded load, never one per event', async () => {
    const s = store(mostlyHidden), el = await open(s);
    await flick(el);
    expect(calls(s)).toBe(5);
    expect(s.overlap).toBe(1);
    expect(loadButton()!.disabled).toBe(false);
  });
  it('goes on past hidden pages only until something is drawn', async () => {
    // 40 drawn, 110 hidden, then drawn again: the second page (120 back) brings the first visible lines.
    const s = store(Array.from({ length: 6000 }, (_, i) => i >= 5850 && i < 5960 ? hidden(i) : line(i))), el = await open(s);
    await flick(el);
    expect(calls(s)).toBe(2);
  });
  it('a slow page: 50 events and more flicks join the one request, the button stays busy, and its landing starts nothing', async () => {
    const s = store(plain, 700), el = await open(s);
    await flick(el, { momentum: true, gap: 1 });
    await flick(el, { events: 10, momentum: true, gap: 1 });
    expect(calls(s)).toBe(1);
    expect(loadButton()!.disabled).toBe(true);
    await waitFor(() => expect(loadButton()!.disabled).toBe(false), { timeout: 3000 });
    // Momentum left over from before the page landed.
    for (const top of [90, 60, 30, 0]) { el.scrollTop = top; await act(async () => { fireEvent.scroll(el); }); }
    await tick(100);
    expect(calls(s)).toBe(1);
    expect(s.overlap).toBe(1);
  });
  it('keeps the reader on the same line, and each later deliberate flick loads one more page', async () => {
    const s = store(plain), el = await open(s);
    touch(el); el.scrollTop = 200; fireEvent.scroll(el); el.scrollTop = 120;
    const fromEnd = el.scrollHeight - 120;
    await act(async () => { fireEvent.scroll(el); }); await tick(120);
    expect(calls(s)).toBe(1);
    expect(el.scrollHeight - el.scrollTop).toBe(fromEnd);
    expect(el.scrollTop).toBe(120 + 6000);
    await flick(el); expect(calls(s)).toBe(2);
    await flick(el); expect(calls(s)).toBe(3);
    expect(new Set(s.client.history.mock.calls.map(c => c[1])).size).toBe(3); // three different cursors
  });
  it('scroll events without a gesture (layout, re-anchoring) never load', async () => {
    const s = store(plain), el = await open(s);
    for (let i = 0; i < 50; i++) { el.scrollTop = 159 - i * 3; await act(async () => { fireEvent.scroll(el); }); }
    await tick(50);
    expect(calls(s)).toBe(0);
  });
  it('stops at the start of the history', async () => {
    const s = store(plain.slice(0, 100)), el = await open(s);
    await flick(el);
    expect(calls(s)).toBe(1);
    expect(loadButton()).toBeNull();
    await flick(el); await flick(el);
    expect(calls(s)).toBe(1);
  });
  it('a failed page asks once, waits for "Try again", then paging goes on', async () => {
    const s = store(plain), el = await open(s);
    s.client.history.mockRejectedValueOnce(new Error('offline'));
    await flick(el, { momentum: true });
    await flick(el, { momentum: true });
    expect(calls(s)).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' })); await tick(120);
    expect(calls(s)).toBe(2);
    expect(s.client.history.mock.calls[1]).toEqual(s.client.history.mock.calls[0]);
    await flick(el);
    expect(calls(s)).toBe(3);
  });
});
