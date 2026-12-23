import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryViewCacheInvoke } from '../cache';
import { createTestHost, msg, row } from './test-companion-host';
import type { CompanionClient } from './companion';
import { readOutbox } from './outbox';
import { readDrafts } from './drafts-store';

vi.mock('../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
import { MobileApp } from './MobileApp';

beforeAll(() => { globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never; window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
beforeEach(() => { localStorage.clear(); vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'info').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

/** A host whose project runs on `provider`; `start` creates a private row the way the companion server would. */
function setup(provider = 'claude', opts: { unloaded?: boolean; failPurge?: string } = {}) {
  const host = createTestHost([row('a', 'Alpha thread', [msg('a1', 'alpha first')])]);
  const start = vi.fn(async (input: Parameters<CompanionClient['start']>[0]) => {
    host.update('a', t => t); // keep the normal row
    host.add(row('priv1', 'Private thread', [msg('p1', 'private hello')], { private: true, privateOwner: 'device-1' }));
    return 'priv1';
  });
  const action = vi.fn(async (input: { thread: string; action: string }) => {
    if (input.action === 'purge') { if (opts.failPurge) throw new Error(opts.failPurge); host.remove(input.thread); }
  });
  const client: CompanionClient = {
    ...host.client, start: start as never, action: action as never,
    snapshot: async (...args) => {
      const reply = await host.client.snapshot(...args);
      return { ...reply, ...(reply.projects ? { projects: reply.projects.map(p => ({ ...p, provider })) } : {}),
        ...(opts.unloaded && reply.threads ? { threads: reply.threads.map(t => t.private ? { ...t, messages: [], messagesLoaded: false } : t) } : {}) };
    },
  };
  return { host, client, start, action };
}
const openAlpha = async () => userEvent.click((await screen.findAllByRole('button', { name: /Alpha thread/ }))[0]);
const openMenu = async () => userEvent.click(await screen.findByRole('button', { name: 'Thread actions' }));

async function startPrivate(client: CompanionClient, text = 'secret plan') {
  render(<MobileApp client={client} viewCacheInvoke={createMemoryViewCacheInvoke()} />);
  await openAlpha();
  await openMenu();
  await userEvent.click(await screen.findByRole('menuitem', { name: /New private thread/ }));
  await userEvent.type(await screen.findByRole('textbox', { name: 'New thread prompt' }), text);
  await userEvent.click(screen.getByRole('button', { name: 'Start thread' }));
}

describe('private threads on the phone', () => {
  it('menu offers New private thread, the composer shows the Private marker and start carries private: true', async () => {
    const { client, start } = setup();
    await startPrivate(client);
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0][0].options?.private).toBe(true);
    expect(start.mock.calls[0][0].prompt).toBe('secret plan');
  });

  it('shows the Private marker with the hint on the new-thread screen', async () => {
    const { client } = setup();
    render(<MobileApp client={client} viewCacheInvoke={createMemoryViewCacheInvoke()} />);
    await openAlpha(); await openMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: /New private thread/ }));
    const note = await screen.findByRole('note', { name: 'Private thread' });
    expect(within(note).getByText('Private')).toBeTruthy();
    expect(within(note).getByText(/Not saved\. Deleted when you close it/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('refuses a private thread on an unsupported account, in words, and does not call start', async () => {
    const { client, start } = setup('gemini');
    render(<MobileApp client={client} viewCacheInvoke={createMemoryViewCacheInvoke()} />);
    await openAlpha(); await openMenu();
    await userEvent.click(await screen.findByRole('menuitem', { name: /New private thread/ }));
    expect((await screen.findAllByText('Private threads are available on Claude, Ollama, OpenRouter and Codex accounts.')).length).toBeGreaterThan(0);
    await userEvent.type(await screen.findByRole('textbox', { name: 'New thread prompt' }), 'hi');
    await userEvent.click(screen.getByRole('button', { name: 'Start thread' }));
    expect(start).not.toHaveBeenCalled();
  });

  it('never persists the private prompt: not in the outbox, not in drafts', async () => {
    const { client, start } = setup();
    await startPrivate(client, 'secret plan');
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(JSON.stringify(readOutbox())).not.toContain('secret plan');
    expect(JSON.stringify(Object.entries(localStorage))).not.toContain('secret plan');
    expect(readDrafts().new ?? '').not.toContain('secret');
  });

  it('an open private thread hides Pin, Archive and Delete, shows Discard, and purges once after the grace period when left', async () => {
    const { client, action } = setup();
    await startPrivate(client);
    await screen.findByText('private hello');
    expect(screen.getByText('Private', { selector: '[data-slot="badge"], .companion-private-badge' })).toBeTruthy();
    await openMenu();
    expect(screen.getByRole('menuitem', { name: 'Discard private thread' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /Pin thread/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: 'Archive' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /Delete/ })).toBeNull();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(await screen.findByRole('button', { name: 'Back to threads' }));
    // Inside the grace period nothing has been purged yet.
    await act(async () => { await new Promise(r => setTimeout(r, 300)); });
    expect(action.mock.calls.filter(c => c[0].action === 'purge')).toHaveLength(0);
    await waitFor(() => expect(action.mock.calls.filter(c => c[0].action === 'purge')).toHaveLength(1), { timeout: 2500 });
    expect(action).toHaveBeenCalledWith({ thread: 'priv1', action: 'purge' });
    await act(async () => { await new Promise(r => setTimeout(r, 1500)); });
    expect(action.mock.calls.filter(c => c[0].action === 'purge')).toHaveLength(1);
  });

  it('does not purge a private thread that never finished loading', async () => {
    const { client, action } = setup('claude', { unloaded: true });
    await startPrivate(client);
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'New thread prompt' })).toBeNull());
    await userEvent.click(await screen.findByRole('button', { name: 'Back to threads' }));
    await act(async () => { await new Promise(r => setTimeout(r, 1600)); });
    expect(action.mock.calls.filter(c => c[0].action === 'purge')).toHaveLength(0);
  });

  it('shows the error text when the purge fails', async () => {
    const { client } = setup('claude', { failPurge: 'host exploded' });
    await startPrivate(client);
    await screen.findByText('private hello');
    await userEvent.click(await screen.findByRole('button', { name: 'Back to threads' }));
    expect(await screen.findByText(/Could not discard the private thread: host exploded/, {}, { timeout: 2500 })).toBeTruthy();
  });

  it('Discard private thread purges at once and leaves the thread', async () => {
    const { client, action } = setup();
    await startPrivate(client);
    await screen.findByText('private hello');
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: 'Discard private thread' }));
    await waitFor(() => expect(action).toHaveBeenCalledWith({ thread: 'priv1', action: 'purge' }));
    await waitFor(() => expect(screen.queryByText('private hello')).toBeNull());
  });
});
