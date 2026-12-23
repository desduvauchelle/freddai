import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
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

const base: Database = {
  ...empty,
  accounts: [{ id: 'cl', name: 'Claude', provider: 'claude', color: '#777' }],
  projects: [
    { id: 'mc', name: 'Master Chief', path: '/mc', color: '#777', policy: 'inherit', account: null, last: null, kind: 'commander' },
  ] as Database['projects'],
  sessions: [],
};
const thread = { id: 'chief-thread', project: 'mc', account: 'cl', title: 'Chief chat', status: 'done', updated: 10, provider_id: null, pending: null, error: null, messages: [{ id: 'm', role: 'user', text: 'Hello chief' }] };
const chiefState = { project: { id: 'mc', name: 'Master Chief', path: '/mc', objective: null, account: null, model: null }, thread_id: 'chief-thread', status: 'idle' };

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('dragging a file over the Master Chief page lights up its composer and a drop attaches the file', async () => {
  localStorage.clear(); resetDrafts(); bridge.handlers = {};
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, sessions: [thread], preferences: { ...base.preferences, last: 'cl', last_selected: 'cl' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return chiefState;
    if (command === 'commander_proposals') return [];
    if (command === 'stage_attachments') return [{ id: 'f1', name: 'report.pdf', bytes: 1, mime: 'application/pdf', sha256: '' }];
    return null;
  });
  render(<DesktopApp />);
  fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
  await screen.findByRole('navigation', { name: 'Settings sections' });
  fireEvent.click(await screen.findByRole('button', { name: /history/i }));
  await screen.findByRole('region', { name: 'Master Chief' });
  await screen.findByText('Hello chief');
  await waitFor(() => expect(bridge.handlers['tauri://drag-enter']).toBeDefined());
  const emit = (type: string, payload: object) => act(async () => { bridge.handlers[`tauri://drag-${type}`]({ payload }); });
  await emit('enter', { paths: ['/tmp/report.pdf'], position: { x: 10, y: 10 } });
  await waitFor(() => expect(document.querySelector('.commander-conversation form[data-drop-active="true"]')).not.toBeNull());
  await emit('drop', { paths: ['/tmp/report.pdf'], position: { x: 10, y: 10 } });
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('stage_attachments', { paths: ['/tmp/report.pdf'] }));
  expect((await screen.findAllByText('report.pdf')).length).toBeGreaterThan(0);
});

it('on the Studio dashboard, dragging a file highlights the embedded Master Chief composer and a drop attaches it there', async () => {
  localStorage.clear(); resetDrafts(); bridge.handlers = {};
  localStorage.setItem('freddai.home.layout', 'studio');
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, sessions: [thread], preferences: { ...base.preferences, last: 'cl', last_selected: 'cl' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return chiefState;
    if (command === 'commander_proposals') return [];
    if (command === 'stage_attachments') return [{ id: 'f1', name: 'report.pdf', bytes: 1, mime: 'application/pdf', sha256: '' }];
    return null;
  });
  render(<DesktopApp />);
  await screen.findByText('Hello chief');
  await waitFor(() => expect(bridge.handlers['tauri://drag-enter']).toBeDefined());
  const emit = (type: string, payload: object) => act(async () => { bridge.handlers[`tauri://drag-${type}`]({ payload }); });
  await emit('enter', { paths: ['/tmp/report.pdf'], position: { x: 10, y: 10 } });
  await waitFor(() => expect(document.querySelector('[data-studio-chief-thread] form[data-drop-active="true"]')).not.toBeNull());
  await emit('drop', { paths: ['/tmp/report.pdf'], position: { x: 10, y: 10 } });
  await waitFor(() => expect(bridge.invoke).toHaveBeenCalledWith('stage_attachments', { paths: ['/tmp/report.pdf'] }));
  expect((await screen.findAllByText('report.pdf')).length).toBeGreaterThan(0);
});

async function openChiefPage() {
  localStorage.clear(); resetDrafts(); bridge.handlers = {};
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === 'snapshot_since') return { ...base, sessions: [thread], preferences: { ...base.preferences, last: 'cl', last_selected: 'cl' }, revision: 1, hostId: 'unit-host', full: true };
    if (command === 'commander_state') return chiefState;
    if (command === 'commander_proposals') return [];
    if (command === 'stage_attachments') return [{ id: 'f1', name: 'a.txt', bytes: 1, mime: 'text/plain', sha256: '' }];
    return null;
  });
  render(<DesktopApp />);
  fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
  await screen.findByRole('navigation', { name: 'Settings sections' });
  fireEvent.click(await screen.findByRole('button', { name: /history/i }));
  await screen.findByRole('region', { name: 'Master Chief' });
  await screen.findByText('Hello chief');
  await waitFor(() => expect(bridge.handlers['tauri://drag-enter']).toBeDefined());
  const emit = (type: string, payload: object) => act(async () => { bridge.handlers[`tauri://drag-${type}`]({ payload }); });
  const form = () => document.querySelector<HTMLFormElement>('.commander-conversation form')!;
  const cue = () => form().querySelector('.composer-drop-cue');
  return { emit, form, cue };
}
const at = { position: { x: 10, y: 10 } };
const sleep = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

it('the drop cue is always mounted (so it can transition out) and names a single file generically', async () => {
  const { emit, form, cue } = await openChiefPage();
  expect(form().getAttribute('data-drop-active')).toBeNull();
  expect(cue()).not.toBeNull();
  expect(cue()!.getAttribute('aria-hidden')).toBe('true');
  expect(form().querySelector('.composer-ants, .composer-drop-hint')).toBeNull();
  await emit('enter', { paths: ['/tmp/a.txt'], ...at });
  await waitFor(() => expect(form().getAttribute('data-drop-active')).toBe('true'));
  expect(cue()!.textContent).toBe('Drop to attach');
});

it('several files: the cue counts them and one drop stages all of them in a single call', async () => {
  const { emit, form, cue } = await openChiefPage();
  const paths = ['/tmp/a.txt', '/tmp/b.txt', '/tmp/c.txt'];
  await emit('enter', { paths, ...at });
  await waitFor(() => expect(form().getAttribute('data-drop-active')).toBe('true'));
  expect(cue()!.textContent).toBe('Drop 3 files to attach');
  await emit('over', { ...at });
  expect(cue()!.textContent).toBe('Drop 3 files to attach');
  await emit('drop', { paths, ...at });
  await waitFor(() => expect(bridge.invoke.mock.calls.filter(([command]) => command === 'stage_attachments')).toEqual([['stage_attachments', { paths }]]));
  await waitFor(() => expect(form().getAttribute('data-drop-active')).toBeNull());
});

it('leave clears the highlight after a short debounce; leave followed at once by enter does not flicker', async () => {
  const { emit, form } = await openChiefPage();
  await emit('enter', { paths: ['/tmp/a.txt'], ...at });
  await waitFor(() => expect(form().getAttribute('data-drop-active')).toBe('true'));
  await emit('leave', {});
  expect(form().getAttribute('data-drop-active')).toBe('true');
  await waitFor(() => expect(form().getAttribute('data-drop-active')).toBeNull());
  await emit('enter', { paths: ['/tmp/a.txt', '/tmp/b.txt'], ...at });
  await waitFor(() => expect(form().getAttribute('data-drop-active')).toBe('true'));
  await emit('leave', {});
  await emit('enter', { paths: ['/tmp/a.txt', '/tmp/b.txt'], ...at });
  await sleep(250);
  expect(form().getAttribute('data-drop-active')).toBe('true');
  await emit('leave', {});
  await emit('over', { ...at });
  await sleep(250);
  expect(form().getAttribute('data-drop-active')).toBe('true');
});
