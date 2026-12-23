import type { BoardMeta } from '../boards/boards-api';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanionDashboard } from './CompanionDashboard';
import { disconnectedClient, type CompanionSnapshot } from './companion';
afterEach(cleanup);
HTMLElement.prototype.scrollIntoView ??= () => {};
function chooseDashboard(label: string, option: string) {
  if (!screen.queryByRole('dialog')) fireEvent.click(screen.getByRole('button', { name: 'Assistant and difficulty' }));
  if (label === 'Difficulty') fireEvent.click(screen.getByRole('button', { name: 'Automatic' }));
  else if (screen.queryByRole('button', { name: /Back to assistants/ })) fireEvent.click(screen.getByRole('button', { name: /Back to assistants/ }));
  fireEvent.click(screen.getByRole('button', { name: option }));
  if (label !== 'Difficulty') fireEvent.click(screen.getByRole('button', { name: 'Close' }));
}
it('counts activity across projects, retains empty projects and opens pending decisions', () => {
  const now = new Date(2026, 10, 4, 12).getTime(), onOpen = vi.fn(), onNew = vi.fn();
  const base = { project: 'p', updated: now, messages: [], canReply: true, queued: 0, error: null };
  const snapshot: CompanionSnapshot = { projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true }, { id: 'empty', name: 'Empty', color: '#777', canStart: false }], threads: [
    { ...base, id: 'running', title: 'Working', status: 'starting' },
    { ...base, id: 'pending', title: 'Approval', status: 'running', pending: { id: 'approval' } as never },
    { ...base, id: 'done', title: 'Finished', status: 'done' },
    { ...base, id: 'old', title: 'Yesterday', status: 'done', updated: now - 86400000 },
    { ...base, id: 'failed', title: 'Failed', status: 'failed' },
  ] };
  render(<CompanionDashboard snapshot={snapshot} connected onOpen={onOpen} onNew={onNew} now={now} />);
  expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
  expect(document.body.textContent).not.toMatch(/needs? you/i);
  expect(screen.getByRole('article', { name: 'Project Empty' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Open project Empty' }));
  expect((screen.getByRole('button', { name: 'New thread in Empty' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  // A thread waiting on a prompt is an ordinary row in Recent with its own status, not a section.
  fireEvent.click(within(screen.getByRole('region', { name: 'Recent conversations' })).getByRole('button', { name: /Approval.*Waiting/ }));
  expect(onOpen).toHaveBeenCalledWith('pending');
  fireEvent.click(screen.getByRole('button', { name: 'Open project Project' }));
  fireEvent.click(screen.getByRole('button', { name: 'New thread in Project' }));
  expect(onNew).toHaveBeenCalledWith('p', undefined);
});
it('offers one global coding agent and passes the choice to new threads', () => {
  const onNew = vi.fn();
  render(<CompanionDashboard connected onNew={onNew} onOpen={vi.fn()} snapshot={{ projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true, resolvedAssistant: 'a', assistants: [{ id: 'a', name: 'Personal', provider: 'claude' }, { id: 'b', name: 'Work', provider: 'codex' }] }], threads: [] }} />);
  chooseDashboard('Coding agent', 'Codex · Work');
  fireEvent.click(screen.getByRole('button', { name: 'Open project Project' }));
  fireEvent.click(screen.getByRole('button', { name: 'New thread in Project' }));
  expect(onNew).toHaveBeenCalledWith('p', 'b');
});
it('applies the global agent across projects and keeps thread navigation in the project panel', () => {
  const onNew = vi.fn(), onOpen = vi.fn();
  const assistants = [{ id: 'a', name: 'Personal', provider: 'claude' }, { id: 'b', name: 'Work', provider: 'codex' }];
  render(<CompanionDashboard connected onNew={onNew} onOpen={onOpen} snapshot={{
    projects: ['One', 'Two'].map(name => ({ id: name, name, color: '#777', canStart: true, resolvedAssistant: 'a', assistants })),
    threads: [{ id: 't', project: 'Two', title: 'Existing task', updated: 1, status: 'done', messages: [], canReply: true, queued: 0, error: null }],
  }} />);
  expect(screen.queryByText('Open latest thread')).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Assistant and difficulty' })).toHaveLength(1);
  chooseDashboard('Coding agent', 'Codex · Work');
  for (const name of ['One', 'Two']) {
    fireEvent.click(screen.getByRole('button', { name: `Open project ${name}` }));
    fireEvent.click(screen.getByRole('button', { name: `New thread in ${name}` }));
    expect(onNew).toHaveBeenLastCalledWith(name, 'b');
  }
  fireEvent.click(screen.getByRole('button', { name: 'Open project Two' }));
  fireEvent.click(screen.getByRole('button', { name: /Existing task/ }));
  expect(onOpen).toHaveBeenCalledWith('t');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('exposes launch and microphone controls directly on cards and honors global fallback and readiness', () => {
  const onNew = vi.fn();
  const snapshot: CompanionSnapshot = { projects: [
    { id: 'p', name: 'Project', color: '#777', canStart: true, resolvedAssistant: 'a', assistants: [{ id: 'a', name: 'Personal', provider: 'claude' }, { id: 'b', name: 'Work', provider: 'codex' }] },
    { id: 'fallback', name: 'Fallback', color: '#777', canStart: true, resolvedAssistant: 'a', assistants: [{ id: 'a', name: 'Personal', provider: 'claude' }] },
    { id: 'blocked', name: 'Blocked', color: '#777', canStart: false },
  ], threads: [] };
  const props = { snapshot, onNew, onOpen: vi.fn(), onDictation: vi.fn(), client: { ...disconnectedClient, transcribeAudio: vi.fn() } };
  const { rerender } = render(<CompanionDashboard {...props} connected />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect((screen.getByRole('button', { name: 'Dictate task in Project' }) as HTMLButtonElement).disabled).toBe(false);
  chooseDashboard('Coding agent', 'Codex · Work');
  fireEvent.click(screen.getByRole('button', { name: 'New thread in Project' }));
  expect(onNew).toHaveBeenLastCalledWith('p', 'b');
  fireEvent.click(screen.getByRole('button', { name: 'New thread in Fallback' }));
  expect(onNew).toHaveBeenLastCalledWith('fallback', 'a');
  expect((screen.getByRole('button', { name: 'New thread in Blocked' }) as HTMLButtonElement).disabled).toBe(true);
  rerender(<CompanionDashboard {...props} connected={false} />);
  for (const name of ['New thread in Project', 'Dictate task in Project']) {
    expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
  }
});

it('leaves only Office in the web surface when native dashboard content is supported', () => {
  const get = vi.fn();
  render(<CompanionDashboard nativeCards nativeContent connected snapshot={{ projects: [], threads: [] }} onOpen={vi.fn()} onNew={vi.fn()}
    client={{ ...disconnectedClient, summaries: { get, generate: vi.fn() } }} />);
  expect(screen.queryByText('Your projects')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Daily summaries' })).toBeNull();
  expect(get).not.toHaveBeenCalled();
});

it.each([false, true])('routes an office recording to the selected project with native cards=%s', async nativeCards => {
  localStorage.setItem('freddai.office.version.v1', 'v1');
  const { waitFor } = await import('@testing-library/react');
  class Recorder {
    static isTypeSupported() { return true; }
    state = 'inactive'; mimeType = 'audio/mp4';
    ondataavailable = (_event: { data: Blob }) => {}; onstop = () => {};
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.ondataavailable({ data: new Blob(['audio']) }); this.onstop(); }
  }
  const original = navigator.mediaDevices;
  vi.stubGlobal('MediaRecorder', Recorder);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }) } });
  const start = vi.fn().mockResolvedValue('new-thread');
  const snapshot: CompanionSnapshot = { threads: [], projects: [
    { id: 'one', name: 'One', color: '#777777', canStart: true },
    { id: 'two', name: 'Two', color: '#777777', canStart: true, provider: 'codex', resolvedAssistant: 'agent', assistants: [{ id: 'agent', provider: 'codex', name: 'Agent' }] },
  ] };
  try {
    render(<CompanionDashboard nativeCards={nativeCards} snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()}
      controls={{ 'new:two:agent:codex': { selection: { model: 'chosen', effort: 'high' } } }}
      client={{ ...disconnectedClient, start, voice: async () => ({ enabled: true, ready: true }), transcribeAudio: async () => ({ text: 'Fix the bug' }) }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Give an order to Two' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dictate task in Two' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop recording in Two' }));
    await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({ project: 'two', assistant: 'agent', prompt: 'Fix the bug', options: expect.objectContaining({ model: 'chosen', effort: 'high' }) })));
    expect(start).toHaveBeenCalledTimes(1);
  } finally { Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: original }); vi.unstubAllGlobals(); }
});

it('shows one shared model and difficulty row outside project cards and saves its selection', () => {
  const onSelectionChange = vi.fn();
  render(<CompanionDashboard connected onNew={vi.fn()} onOpen={vi.fn()} onSelectionChange={onSelectionChange}
    snapshot={{ projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true, resolvedAssistant: 'a', assistants: [{ id: 'a', name: 'Personal', provider: 'claude' }] }], threads: [] }} />);
  expect(screen.getAllByRole('button', { name: 'Assistant and difficulty' })).toHaveLength(1);
  expect(screen.getByRole('button', { name: 'Assistant and difficulty' }).closest('.companion-project-card')).toBeNull();
  chooseDashboard('Difficulty', 'Smart');
  expect(onSelectionChange).toHaveBeenLastCalledWith('new:p:a:claude', { model: 'freddai-level:smart', effort: 'default' });
});

it('shows the resolved saved provider and follows changes without pinning it', () => {
  const onNew = vi.fn(), onGlobalAssistantChange = vi.fn();
  const assistants = [{ id: 'a', name: 'Personal', provider: 'claude' }, { id: 'b', name: 'RS', provider: 'codex' }];
  const snapshot = (id: string): CompanionSnapshot => ({ projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true, resolvedAssistant: id, assistants }], threads: [] });
  const props = { connected: true, onNew, onOpen: vi.fn(), onGlobalAssistantChange, globalAssistant: '' };
  const view = render(<CompanionDashboard {...props} snapshot={snapshot('b')} />);
  expect(screen.getByRole('button', { name: 'Assistant and difficulty' }).textContent).toContain('Codex · RS');
  view.rerender(<CompanionDashboard {...props} snapshot={snapshot('a')} />);
  expect(screen.getByRole('button', { name: 'Assistant and difficulty' }).textContent).toBe('Claude · Normal');
  fireEvent.click(screen.getByRole('button', { name: 'New thread in Project' }));
  expect(onNew).toHaveBeenCalledWith('p', 'a');
  expect(onGlobalAssistantChange).not.toHaveBeenCalled();
});
it('uses manual visibility in companion cards and Office regardless of age or schedules', () => {
  localStorage.removeItem('freddai.office.recent-only.v1');
  const now = new Date(2026, 10, 4, 12).getTime(), old = now - 30 * 86400000;
  const base = { updated: old, messages: [], canReply: true, queued: 0, error: null, status: 'done' };
  const snapshot = { projects: [{ id: 'fresh', name: 'Fresh', color: '#777', canStart: true }, { id: 'stale', name: 'Stale', color: '#777', canStart: true, dashboard_hidden: true }, { id: 'sched', name: 'Sched', color: '#777', canStart: true }],
    threads: [{ ...base, id: 't1', project: 'fresh', title: 'A', updated: now }, { ...base, id: 't2', project: 'stale', title: 'B' }, { ...base, id: 't3', project: 'sched', title: 'C' }],
    schedules: [{ id: 's', name: 'Nightly', project: 'sched', enabled: true, next_due: now + 3600000 }] } as unknown as CompanionSnapshot;
  render(<CompanionDashboard snapshot={snapshot} connected onNew={vi.fn()} onOpen={vi.fn()} now={now} />);
  // The Office mini card keeps its options in the "Workspace options" menu (the "Showing visible projects" label only exists in the fullscreen Office legend).
  fireEvent.click(screen.getByRole('button', { name: 'Workspace options' }));
  expect(screen.getByRole('menuitem', { name: /Show hidden \(1\)/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('article', { name: 'Project Stale' })).toBeNull();
  expect(screen.getByRole('article', { name: 'Project Sched' })).toBeTruthy();
  localStorage.removeItem('freddai.office.recent-only.v1');
});

it('shows a pending row under the project instead of a Sending message paragraph', () => {
  const onOpen = vi.fn();
  const outbox = [{ id: 'o1', thread: '', project: 'p', prompt: 'Ship the release', ordinal: 1, startsTurn: true, acknowledged: false, attachments: [] }];
  render(<CompanionDashboard connected onNew={vi.fn()} onOpen={onOpen} outbox={outbox} snapshot={{ projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true }], threads: [] }} />);
  expect(screen.queryByText('Sending message…')).toBeNull();
  expect(screen.getByRole('heading', { name: 'Project' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Ship the release/ }));
  expect(onOpen).toHaveBeenCalledWith('outbox:o1');
});

it('has no Needs you section; a waiting thread is a normal Recent row with its own status', () => {
  const base = { project: 'p', updated: 1, messages: [], canReply: true, queued: 0, error: null };
  const projects = [{ id: 'p', name: 'Project', color: '#777', canStart: true }];
  const { rerender } = render(<CompanionDashboard connected onOpen={vi.fn()} onNew={vi.fn()} snapshot={{ projects, threads: [
    { ...base, id: 'pending', title: 'Approval', status: 'running', pending: { id: 'approval' } as never }] }} />);
  expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
  expect(screen.queryByText('Your projects')).toBeNull();
  expect(within(screen.getByRole('region', { name: 'Recent conversations' })).getByRole('button', { name: /Approval.*Waiting/ })).toBeTruthy();
  rerender(<CompanionDashboard connected onOpen={vi.fn()} onNew={vi.fn()} snapshot={{ projects, threads: [{ ...base, id: 'done', title: 'Done', status: 'done' }] }} />);
  expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
});

it('lists Recent conversations before stats, opens a row, and hides when native or empty', () => {
  const base = { project: 'p', updated: 1, messages: [], canReply: true, queued: 0, error: null };
  const projects = [{ id: 'p', name: 'Project', color: '#777', canStart: true }];
  const threads = [{ ...base, id: 'a', title: 'Older', status: 'done', updated: 1 }, { ...base, id: 'b', title: 'Newer', status: 'done', updated: 2 }];
  const onOpen = vi.fn();
  const client = { ...disconnectedClient, stats: { stats: () => new Promise(() => {}), git: () => new Promise(() => {}) } } as never;
  const { rerender } = render(<CompanionDashboard connected client={client} onOpen={onOpen} onNew={vi.fn()} snapshot={{ projects, threads }} />);
  const recent = screen.getByRole('region', { name: 'Recent conversations' });
  expect(within(recent).getAllByRole('button').map(b => b.textContent)).toEqual(['NewerProject', 'OlderProject']);
  expect(recent.compareDocumentPosition(screen.getByRole('article', { name: 'Project Project' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const stats = document.querySelector('.companion-native-stats');
  expect(stats).toBeTruthy();
  expect(recent.compareDocumentPosition(stats!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(within(recent).getByRole('button', { name: /Older/ }));
  expect(onOpen).toHaveBeenCalledWith('a');
  rerender(<CompanionDashboard connected nativeContent client={client} onOpen={onOpen} onNew={vi.fn()} snapshot={{ projects, threads }} />);
  expect(screen.queryByRole('region', { name: 'Recent conversations' })).toBeNull();
  rerender(<CompanionDashboard connected client={client} onOpen={onOpen} onNew={vi.fn()} snapshot={{ projects, threads: [] }} />);
  expect(screen.queryByRole('region', { name: 'Recent conversations' })).toBeNull();
});

it('passes the selected card workspace to remove and move actions on companions', () => {
  const move = vi.fn();
  render(<CompanionDashboard connected onOpen={vi.fn()} onNew={vi.fn()} onMoveProjectWorkspace={move}
    snapshot={{ projects: [{ id: 'p', name: 'Shared', color: '#888', canStart: false }], threads: [],
      workspaces: [{ id: 'a', name: 'Work', color: '#888', projects: ['p'] }, { id: 'b', name: 'Play', color: '#888', projects: ['p'] }] }} />);
  fireEvent.contextMenu(screen.getAllByRole('article', { name: 'Project Shared' })[1]);
  openMove();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Work' }));
  expect(move).toHaveBeenLastCalledWith('p', 'b', 'a');
  fireEvent.contextMenu(screen.getAllByRole('article', { name: 'Project Shared' })[0]);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from workspace' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(move).toHaveBeenLastCalledWith('p', 'b', 'a');
  fireEvent.contextMenu(screen.getAllByRole('article', { name: 'Project Shared' })[0]);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from workspace' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove from workspace' }));
  expect(move).toHaveBeenLastCalledWith('p', 'a', null);
});

function openMove() {
  const t = screen.getByRole("menuitem", { name: "Move to workspace" });
  fireEvent.keyDown(t, { key: "ArrowRight" });
}

it('reports the height of the Office card that is currently mounted, including after the Office version is switched', async () => {
  const heights = new Map<string, number>([['office-mini', 380], ['office7-mini', 260]]);
  const watched = new Set<Element>(); const callbacks = new Set<ResizeObserverCallback>();
  vi.stubGlobal('ResizeObserver', class { constructor(cb: ResizeObserverCallback) { callbacks.add(cb); } observe(el: Element) { watched.add(el); } unobserve(el: Element) { watched.delete(el); } disconnect() { watched.clear(); } });
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) { return { height: heights.get(this.className.split(' ')[0]) ?? 0 } as DOMRect; });
  localStorage.setItem('freddai.office.version.v1', 'v7');
  const onOfficeHeightChange = vi.fn();
  try {
    render(<CompanionDashboard connected nativeContent nativeCards onOpen={vi.fn()} onNew={vi.fn()} onOfficeHeightChange={onOfficeHeightChange} snapshot={{ projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true }], threads: [] }} />);
    expect([...watched].map(el => el.className.split(' ')[0]).filter(c => c.endsWith('-mini'))).toEqual(['office7-mini']);
    expect(onOfficeHeightChange).toHaveBeenLastCalledWith(260);
    await act(async () => { localStorage.setItem('freddai.office.version.v1', 'v1'); window.dispatchEvent(new CustomEvent('freddai:office-version', { detail: 'v1' })); });
    expect([...watched].map(el => el.className.split(' ')[0]).filter(c => c.endsWith('-mini'))).toEqual(['office-mini']);
    expect(onOfficeHeightChange).toHaveBeenLastCalledWith(380);
    heights.set('office-mini', 400);
    act(() => callbacks.forEach(cb => cb([], {} as ResizeObserver)));
    expect(onOfficeHeightChange).toHaveBeenLastCalledWith(400);
  } finally { rect.mockRestore(); vi.unstubAllGlobals(); localStorage.removeItem('freddai.office.version.v1'); }
});

it('shows a Pinned group first with Pin/Unpin and no workspace actions on pinned cards', () => {
  const onSetProjectPinned = vi.fn(), onMoveProjectWorkspace = vi.fn();
  const snapshot: CompanionSnapshot = {
    projects: [{ id: 'a', name: 'Alpha', color: '#777', canStart: true }, { id: 'b', name: 'Beta', color: '#777', canStart: true, dashboard_pinned: true }],
    threads: [], workspaces: [{ id: 'w', name: 'Work', color: '#777', projects: ['a', 'b'] }],
  };
  render(<CompanionDashboard snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} onSetProjectPinned={onSetProjectPinned} onMoveProjectWorkspace={onMoveProjectWorkspace} />);
  expect(screen.getAllByRole('region').map(r => r.getAttribute('aria-label')).filter(n => n === 'Pinned' || n === 'Work')).toEqual(['Pinned', 'Work']);
  expect(screen.getAllByRole('article', { name: 'Project Beta' })).toHaveLength(1);
  fireEvent.contextMenu(screen.getByRole('article', { name: 'Project Beta' }));
  expect(screen.queryByRole('menuitem', { name: 'Remove from workspace' })).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Unpin project' }));
  expect(onSetProjectPinned).toHaveBeenCalledWith('b', false);
});

const fxBoard = (id: string, title: string, scope: BoardMeta['scope'], over: Partial<BoardMeta> = {}) => ({ id, title, scope, archived: false, status: 'ok', updatedAt: Date.now() - 20 * 60_000, ...over }) as BoardMeta;

it('draws global board chips between the Office and the project cards, with a visible failure marker, and opens a board on tap', () => {
  const onOpenBoard = vi.fn(), onShowBoards = vi.fn();
  const snapshot: CompanionSnapshot = { projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true }], threads: [] };
  const boards = [fxBoard('a', 'Now', { kind: 'global' }, { status: 'failed' })];
  const { container } = render(<CompanionDashboard snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} boards={boards} onOpenBoard={onOpenBoard} onShowBoards={onShowBoards} />);
  const row = screen.getByRole('button', { name: /Open board Now/ });
  expect(within(row).getByText('Refresh failed')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Your projects' })).toBeNull();
  const heading = screen.getByRole('article', { name: 'Project Project' });
  expect(row.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const office = container.querySelector('[data-office], .office, [aria-label*="Office" i]');
  if (office) expect(office.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(row);
  expect(onOpenBoard).toHaveBeenCalledWith('a');
  fireEvent.click(screen.getByRole('button', { name: 'All boards' }));
  expect(onShowBoards).toHaveBeenCalledWith();
});

it('puts workspace boards under the workspace heading and project boards in the card footer (max 3, then "+N more" filtered to the project); archived boards never show', () => {
  const onOpenBoard = vi.fn(), onShowBoards = vi.fn();
  const snapshot: CompanionSnapshot = {
    projects: [{ id: 'p', name: 'Alpha', color: '#777', canStart: true }, { id: 'q', name: 'Beta', color: '#777', canStart: true }],
    threads: [], workspaces: [{ id: 'w', name: 'Work', color: '#777', projects: ['p'] }],
  };
  const project = (id: string, title: string) => fxBoard(id, title, { kind: 'project', id: 'p' });
  const boards = [fxBoard('ws', 'Pipeline', { kind: 'workspace', id: 'w' }), project('p1', 'One'), project('p2', 'Two'), project('p3', 'Three'), project('p4', 'Four'),
    fxBoard('gone', 'Archived one', { kind: 'project', id: 'q' }, { archived: true })];
  render(<CompanionDashboard snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} boards={boards} onOpenBoard={onOpenBoard} onShowBoards={onShowBoards} />);
  const work = screen.getByRole('region', { name: 'Work' });
  const pipeline = within(work).getByRole('button', { name: /Open board Pipeline/ });
  expect(screen.getByRole('heading', { name: 'Work' }).compareDocumentPosition(pipeline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const alpha = screen.getByRole('article', { name: 'Project Alpha' });
  expect(within(alpha).getAllByRole('button', { name: /^Open board/ })).toHaveLength(3);
  fireEvent.click(within(alpha).getByRole('button', { name: /Show 1 more board/ }));
  expect(onShowBoards).toHaveBeenCalledWith({ kind: 'project', id: 'p' });
  fireEvent.click(within(alpha).getByRole('button', { name: /Open board Four/ }));
  expect(onOpenBoard).toHaveBeenCalledWith('p4');
  expect(screen.queryByText('Archived one')).toBeNull();
  expect(within(screen.getByRole('article', { name: 'Project Beta' })).queryAllByRole('button', { name: /^Open board/ })).toHaveLength(0);
});

it('shows nothing for boards when there are none, and a visible error when the list failed', () => {
  const snapshot: CompanionSnapshot = { projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true }], threads: [] };
  const { rerender } = render(<CompanionDashboard snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} boards={[]} />);
  expect(screen.queryByRole('group', { name: 'Global boards' })).toBeNull();
  rerender(<CompanionDashboard snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} boards={[]} boardsError="Mac said no" />);
  expect(screen.getByRole('alert').textContent).toBe('Could not load boards: Mac said no');
});

const NOTICE = 'Boards are unavailable until Freddai finishes updating. Restart Freddai on your Mac to see them.';
const notice = () => screen.queryByRole('status', { name: '' }) && screen.queryByText(NOTICE);
it('shows a calm status notice where the global strip would be when the host does not know Boards, and not when boards load or are empty', () => {
  const snapshot: CompanionSnapshot = { projects: [{ id: 'p', name: 'Project', color: '#777', canStart: true }], threads: [] };
  const { rerender } = render(<CompanionDashboard snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} boardsUnavailable />);
  const el = screen.getByText(NOTICE);
  expect(el.getAttribute('role')).toBe('status');
  expect(screen.queryByRole('button', { name: /restart/i })).toBeNull();
  expect(el.compareDocumentPosition(screen.getByRole('article', { name: 'Project Project' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  rerender(<CompanionDashboard snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} boards={[fxBoard('a', 'Now', { kind: 'global' })]} />);
  expect(notice()).toBeNull();
  rerender(<CompanionDashboard snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} boards={[]} />);
  expect(notice()).toBeNull();
  rerender(<CompanionDashboard snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} boardsUnavailable />);
  expect(screen.getByText(NOTICE)).toBeTruthy();
  rerender(<CompanionDashboard snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} boards={[fxBoard('a', 'Now', { kind: 'global' })]} />);
  expect(notice()).toBeNull();
});

describe('top bar and scope', () => {
  const base = { updated: 1, messages: [], canReply: true, queued: 0, error: null };
  const assistants = [{ id: 'a', name: 'Personal', provider: 'claude' }];
  const projects = ['One', 'Two', 'Three'].map(name => ({ id: name, name, color: '#777', canStart: true, resolvedAssistant: 'a', assistants }));
  const snapshot: CompanionSnapshot = { projects, threads: [
    { ...base, id: 't1', project: 'One', title: 'In one', status: 'done' },
    { ...base, id: 't2', project: 'Two', title: 'In two', status: 'done' },
    { ...base, id: 't3', project: 'Three', title: 'In three', status: 'running', pending: { id: 'x' } as never },
  ], workspaces: [{ id: 'w1', name: 'Work', color: '#777', projects: ['One', 'Two'] }, { id: 'w2', name: 'Home', color: '#777', projects: ['Three'] }] };
  const names = () => screen.queryAllByRole('article').map(a => a.getAttribute('aria-label'));
  beforeEach(() => localStorage.clear());

  it('has no "Your projects" heading and puts filters, eye toggle and model picker before the Office and the cards', () => {
    const { container } = render(<CompanionDashboard snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} />);
    expect(screen.queryByRole('heading', { name: 'Your projects' })).toBeNull();
    const bar = screen.getByRole('toolbar', { name: 'Dashboard filters' });
    expect(within(bar).getByRole('combobox', { name: 'Scope' })).toBeTruthy();
    expect(within(bar).getByRole('button', { name: 'Show hidden projects' })).toBeTruthy();
    expect(within(bar).getByRole('button', { name: 'Assistant and difficulty' })).toBeTruthy();
    const office = container.querySelector('.office-mini, .office7-mini, .office-creative-mini');
    if (office) expect(bar.compareDocumentPosition(office) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bar.compareDocumentPosition(screen.getByRole('article', { name: 'Project One' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
  });
  it('lists All, workspaces, then projects, and filters cards and Recent to the chosen scope (and remembers it)', () => {
    render(<CompanionDashboard snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} />);
    const select = screen.getByRole('combobox', { name: 'Scope' }) as HTMLSelectElement;
    expect([...select.options].map(o => o.textContent)).toEqual(['All projects', 'Work', 'Home', 'One', 'Two', 'Three']);
    expect(names()).toEqual(['Project One', 'Project Two', 'Project Three']);
    fireEvent.change(select, { target: { value: 'ws:w1' } });
    expect(names()).toEqual(['Project One', 'Project Two']);
    expect(within(screen.getByRole('region', { name: 'Recent conversations' })).queryByText('In three')).toBeNull();
    expect(localStorage.getItem('freddai.mobile.home.scope')).toBe('ws:w1');
    fireEvent.change(select, { target: { value: 'project:Three' } });
    expect(names()).toEqual(['Project Three']);
    expect(within(screen.getByRole('region', { name: 'Recent conversations' })).getByText('In three')).toBeTruthy();
    fireEvent.change(select, { target: { value: 'all' } });
    expect(names()).toHaveLength(3);
  });
  it('falls back to All for a stored scope that no longer exists', () => {
    localStorage.setItem('freddai.mobile.home.scope', 'ws:deleted');
    render(<CompanionDashboard snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} />);
    expect((screen.getByRole('combobox', { name: 'Scope' }) as HTMLSelectElement).value).toBe('all');
    expect(names()).toHaveLength(3);
  });
  it('draws no web top bar when the native shell owns the cards', () => {
    render(<CompanionDashboard nativeCards nativeContent snapshot={snapshot} connected onOpen={vi.fn()} onNew={vi.fn()} />);
    expect(screen.queryByRole('toolbar', { name: 'Dashboard filters' })).toBeNull();
  });
});
