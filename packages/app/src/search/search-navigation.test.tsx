import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MobileApp } from '../mobile/MobileApp';
import { DesktopApp } from '../desktop/DesktopApp';
import { disconnectedClient } from '../mobile/companion';
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false, invoke: vi.fn(async () => null) }));
vi.mock('../desktop/Dormouse', () => ({ Dormouse: () => null }));
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it('opens global search from desktop settings and Escape preserves settings', () => {
  render(<DesktopApp />);
  fireEvent.keyDown(window, { key: ',', ctrlKey: true });
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  expect(screen.getByRole('combobox', { name: 'Search threads and projects' })).toBeTruthy();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.getByRole('navigation', { name: 'Settings sections' })).toBeTruthy();
});
it('opens a companion conversation from search without sending a message', async () => {
  const start = vi.fn();
  render(<MobileApp client={{ ...disconnectedClient, start, async snapshot() { return {
    projects: [{ id: 'p', name: 'Project', canStart: false, color: '#888' }],
    threads: [{ id: 't', project: 'p', title: 'Find this conversation', status: 'done', updated: 1, messages: [], canReply: true, queued: 0, error: null }],
  }; } }} />);
  await screen.findAllByRole('button', { name: /Find this conversation/ });
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
  const input = screen.getByRole('combobox');
  fireEvent.change(input, { target: { value: 'Find this' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(await screen.findByRole('textbox', { name: 'Reply' })).toBeTruthy();
  expect(start).not.toHaveBeenCalled();
});
