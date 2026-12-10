import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';
import { resetDrafts } from './drafts';

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), handlers: {} as Record<string, (e: { payload: unknown }) => void> }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'main', onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (e: { payload: unknown }) => void) => { bridge.handlers[name] = handler; return () => {}; },
}));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./VoiceControls', () => ({ MicButton: () => null, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));

const snapshot: Database = {
  ...empty,
  accounts: [{ id: 'agent-a', name: 'Agent A', provider: 'claude', color: '#777' }],
  projects: [
    { id: 'p1', name: 'First project', path: '/one', color: '#777', policy: 'inherit', account: null, last: 'agent-a' },
    { id: 'p2', name: 'Second project', path: '/two', color: '#888', policy: 'inherit', account: null, last: 'agent-a' },
  ],
  sessions: [],
  preferences: { last_selected: 'agent-a', last: null },
};
let fail = false;
let layout: 'classic' | 'studio' = 'classic';
beforeEach(() => {
  localStorage.clear(); localStorage.setItem('freddai.home.layout', layout); resetDrafts();
  bridge.handlers = {}; fail = false;
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...snapshot, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'stage_attachments') {
      if (fail) throw new Error('report.pdf is too large');
      return [{ id: 'fixture-file', name: 'report.pdf', bytes: 1, mime: 'application/pdf', sha256: '' }];
    }
    return null;
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); document.elementFromPoint = undefined as never; });

const emit = (type: string, payload: object) => act(async () => { bridge.handlers[`tauri://drag-${type}`]({ payload }); });
const hoverCard = (name: string | null) => {
  const card = name ? screen.getByRole('article', { name }).closest('[data-home-project]') : null;
  document.elementFromPoint = (() => card ?? document.body) as never;
};
const position = { x: 10, y: 10 };

for (const mode of ['classic', 'studio'] as const) describe(`${mode} dashboard`, () => {
  beforeEach(() => { layout = mode; localStorage.setItem('freddai.home.layout', mode); });

  it('highlights only the hovered project card and clears on leave', async () => {
    render(<DesktopApp />);
    await screen.findByRole('article', { name: 'Project Second project' });
    await waitFor(() => expect(bridge.handlers['tauri://drag-enter']).toBeDefined());
    hoverCard('Project Second project');
    await emit('enter', { paths: ['/tmp/report.pdf'], position });
    const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-home-project]'));
    expect(cards.filter(c => c.dataset.fileDrop === 'true').map(c => c.dataset.homeProject)).toEqual(['p2']);
    expect(cards.filter(c => c.querySelector('.composer-ants')).map(c => c.dataset.homeProject)).toEqual(['p2']);
    expect(document.querySelector('[data-drop-active="true"]')).toBeNull();
    await emit('leave', {});
    expect(document.querySelector('[data-file-drop]')).toBeNull();
  });

  it('opens the new-thread composer for the dropped-on project with the file attached and sends nothing', async () => {
    render(<DesktopApp />);
    await screen.findByRole('article', { name: 'Project Second project' });
    await waitFor(() => expect(bridge.handlers['tauri://drag-drop']).toBeDefined());
    hoverCard('Project Second project');
    await emit('drop', { paths: ['/tmp/report.pdf'], position });
    const sheet = await screen.findByRole('dialog', { name: 'New thread' });
    expect(await within(sheet).findByText(/report\.pdf/)).toBeTruthy();
    expect(bridge.invoke).toHaveBeenCalledWith('stage_attachments', { paths: ['/tmp/report.pdf'] });
    expect(within(sheet).getAllByText(/Second project/i).length).toBeGreaterThan(0);
    for (const command of ['launch', 'queue_message']) expect(bridge.invoke.mock.calls.some(([c]) => c === command)).toBe(false);
    expect(document.querySelector('[data-file-drop]')).toBeNull();
  });

  it('does nothing when the drop lands outside every project card', async () => {
    render(<DesktopApp />);
    await screen.findByRole('article', { name: 'Project Second project' });
    await waitFor(() => expect(bridge.handlers['tauri://drag-drop']).toBeDefined());
    hoverCard(null);
    await emit('drop', { paths: ['/tmp/report.pdf'], position });
    expect(screen.queryByRole('dialog', { name: 'New thread' })).toBeNull();
    expect(bridge.invoke.mock.calls.some(([c]) => c === 'stage_attachments')).toBe(false);
  });

  it('shows a visible error when attaching the dropped file fails', async () => {
    fail = true;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<DesktopApp />);
    await screen.findByRole('article', { name: 'Project First project' });
    await waitFor(() => expect(bridge.handlers['tauri://drag-drop']).toBeDefined());
    hoverCard('Project First project');
    await emit('drop', { paths: ['/tmp/report.pdf'], position });
    expect((await screen.findAllByText(/Could not attach the dropped file: report\.pdf is too large/)).length).toBeGreaterThan(0);
    expect(error).toHaveBeenCalledWith('[native-drop] could not attach files dropped on project', expect.anything());
    error.mockRestore();
  });
});
