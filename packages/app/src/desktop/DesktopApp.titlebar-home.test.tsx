import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useImperativeHandle, useState, type ReactNode, type Ref } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { empty, type Database } from './types';
import { DesktopApp } from './DesktopApp';

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('./Dormouse', () => ({ Dormouse: () => null }));
vi.mock('./VoiceControls', () => ({ MicButton: () => null, VoiceNotice: () => null, useHoldToTalk: () => {} }));
vi.mock('./use-app-update', () => ({ useAppUpdate: () => ({ state: { state: 'idle' } }) }));
// jsdom has no layout, so the real panel never collapses: this stand-in honours collapse()/expand() and reports the size.
vi.mock('@freddai/ui/components/resizable', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    ResizablePanel: ({ children, panelRef, onResize }: { children?: ReactNode; panelRef?: Ref<unknown>; onResize?: (size: { asPercentage: number }) => void }) => {
      const [collapsed, setCollapsed] = useState(false);
      useImperativeHandle(panelRef, () => ({
        isCollapsed: () => collapsed,
        collapse: () => { setCollapsed(true); onResize?.({ asPercentage: 0 }); },
        expand: () => { setCollapsed(false); onResize?.({ asPercentage: 42 }); },
      }), [collapsed, onResize]);
      return <div hidden={collapsed}>{children}</div>;
    },
  };
});

const snapshot: Database = {
  ...empty,
  accounts: [{ id: 'unit-agent', name: 'Unit agent', provider: 'claude', color: '#777' }],
  projects: [{ id: 'p', name: 'Unit project', path: '/unit', color: '#777', policy: 'fixed', account: 'unit-agent', last: null }],
  sessions: [{ id: 'old', project: 'p', account: 'unit-agent', title: 'Existing conversation', status: 'done', updated: 10, provider_id: null, pending: null, error: null, messages: [{ id: 'm', role: 'user', text: 'Original conversation message' }] }],
};
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(async (command: string) => command === 'snapshot_since' ? { ...snapshot, revision: 1, hostId: 'unit-host', full: true } : null);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('brand is the Dashboard button; there is no sidebar toggle and no separate Home button', async () => {
  render(<DesktopApp />);
  await screen.findAllByText('Unit project');
  const header = document.querySelector('header.app-titlebar') as HTMLElement;
  const brand = within(header).getByRole('button', { name: 'Dashboard' });
  expect(brand.className).toContain('titlebar-brand');
  expect(brand.getAttribute('title')).toBe('Dashboard (⌘ 1)');
  expect(brand.getAttribute('aria-current')).toBe('page');
  expect(header.querySelector('.titlebar-home-button:not(.titlebar-chief-button):not(.titlebar-scout-button)')).toBeNull();
  expect(within(header).queryByRole('button', { name: /thread list/ })).toBeNull();
  fireEvent.click(screen.getAllByText('Existing conversation')[0]);
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Thread actions' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open as page' }));
  expect(screen.queryByRole('region', { name: 'Home' })).toBeNull();
  expect(brand.getAttribute('aria-current')).toBeNull();
  fireEvent.click(brand);
  expect(await screen.findByRole('region', { name: 'Home' })).toBeTruthy();
  expect(brand.getAttribute('aria-current')).toBe('page');
});

it('titlebar right side reads: stats, scope + agent, intake + search, quick actions, view + settings; no More actions menu', async () => {
  render(<DesktopApp />);
  await screen.findAllByText('Unit project');
  const actions = document.querySelector('header.app-titlebar .titlebar-actions') as HTMLElement;
  const labelOf = (el: Element) => el.getAttribute('aria-label') ?? el.getAttribute('role') ?? el.className;
  const kids = [...actions.children].map(labelOf);
  const at = (l: string) => kids.findIndex(k => k === l);
  expect(at('Thread statistics')).toBe(0);
  expect(at('Thread statistics')).toBeLessThan(at('Scope and agent'));
  expect(at('Scope and agent')).toBeLessThan(at('Intake and search'));
  expect(at('Intake and search')).toBeLessThan(at('Quick actions'));
  expect(at('Quick actions')).toBeLessThan(at('View and settings'));
  expect(kids.some(k => /layout/i.test(k))).toBe(false);
  expect(kids.at(-1)).toBe('View and settings');
  expect(within(actions.lastElementChild as HTMLElement).getAllByRole('button').map(b => b.getAttribute('aria-label')).at(-1)).toBe('Settings');
  expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
});

it('the gear opens Settings, whose Updates page offers Check for updates', async () => {
  render(<DesktopApp />);
  await screen.findAllByText('Unit project');
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  expect(await screen.findByRole('navigation', { name: 'Settings sections' })).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Advanced' }));
  fireEvent.click(screen.getByRole('button', { name: 'Updates' }));
  expect(await screen.findByRole('button', { name: 'Check for updates' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Screen grab' })).toBeTruthy();
});

it('"/" opens the global search unless typing in a field', async () => {
  render(<DesktopApp />);
  await screen.findAllByText('Unit project');
  const input = document.createElement('input'); document.body.appendChild(input);
  fireEvent.keyDown(input, { key: '/' });
  expect(screen.queryByRole('dialog')).toBeNull();
  input.remove();
  fireEvent.keyDown(document.body, { key: '/' });
  expect(await screen.findByRole('dialog')).toBeTruthy();
});

it('keeps the gaps between titlebar action buttons draggable', async () => {
  render(<DesktopApp />);
  await screen.findAllByText('Unit project');
  const actions = document.querySelector('header.app-titlebar .titlebar-actions') as HTMLElement;
  expect(actions.hasAttribute('data-tauri-drag-region')).toBe(true);
  expect(within(actions).getAllByRole('button').some(b => b.hasAttribute('data-tauri-drag-region'))).toBe(false);
});

it('Studio is the only home: no sidebar, no thread-list toggle, Dashboard only in the titlebar (Scout is a dashboard tab)', async () => {
  render(<DesktopApp />);
  const header = document.querySelector('header.app-titlebar') as HTMLElement;
  expect(await within(header).findByRole('button', { name: 'Dashboard' })).toBeTruthy();
  expect(within(header).queryByRole('button', { name: 'Scout' })).toBeNull();
  expect(within(header).queryByRole('button', { name: 'Open Master Chief' })).toBeNull();
  expect(within(header).queryByRole('button', { name: /thread list/ })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Threads' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Open Scout' })).toBeNull();
});

it('keeps Studio without a sidebar while a thread is open from the dashboard, and Escape returns to it', async () => {
  render(<DesktopApp />);
  const header = document.querySelector('header.app-titlebar') as HTMLElement;
  await within(header).findByRole('button', { name: 'Dashboard' });
  fireEvent.click((await screen.findAllByText('Existing conversation'))[0]);
  await screen.findByRole('button', { name: 'Thread actions' });
  expect(screen.queryByRole('region', { name: 'Threads' })).toBeNull();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Thread actions' })).toBeNull());
  expect(screen.getByRole('region', { name: 'Home' })).toBeTruthy();
  expect(within(header).getByRole('button', { name: 'Dashboard' })).toBeTruthy();
});
