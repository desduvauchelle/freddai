import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createFixtureClient } from './fixture-client';
import { MobileApp } from './MobileApp';
import { setNativePlatform } from './native-platform';

vi.mock('../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
beforeAll(() => { window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
// These tests drive the Master Chief cluster, which lives in the dashboard's Master Chief segment.
beforeEach(() => { localStorage.clear(); localStorage.setItem('freddai.dashboard.mobileView', 'chief'); });
afterEach(() => { cleanup(); setNativePlatform(null); });

it('iOS: the Master Chief chat keeps its header avatar (the only chat that does)', async () => {
  setNativePlatform('ios');
  render(<MobileApp client={createFixtureClient()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dashboard' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open Master Chief' }));
  const header = await screen.findByRole('banner', { name: 'Master Chief header' });
  expect(header.querySelector('.companion-fh-avatar-wrap')).not.toBeNull();
  expect(header.querySelector('[data-avatarless]')).toBeNull();
  expect(await within(header).findByRole('button', { name: /open Board, Activity, Threads and Notes/ })).toBeTruthy();
});

// The Master Chief context is managed automatically: no usage ring in its chat (nor in project manager chats, which share `isChiefChat`). Normal threads keep it.
const usage = { context_tokens: 250, context_window: 1000, input_tokens: 250, cached_input_tokens: null };
const withUsage = (client: ReturnType<typeof createFixtureClient>) => ({
  ...client,
  snapshot: async (...args: Parameters<typeof client.snapshot>) => {
    const snap = await client.snapshot(...args);
    return { ...snap, threads: snap.threads.map(t => ({ ...t, usage })) };
  },
}) as typeof client;
const usageIndicator = () => screen.queryByLabelText(/Context 75% left/);

it('web companion: no context usage indicator in the Master Chief chat, but a normal thread keeps it', async () => {
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never;
  setNativePlatform(null);
  const { unmount } = render(<MobileApp client={withUsage(createFixtureClient())} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dashboard' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open Master Chief' }));
  await screen.findByText('What is blocked today?');
  expect(usageIndicator()).toBeNull();
  unmount();
  render(<MobileApp client={withUsage(createFixtureClient())} />);
  fireEvent.click(await screen.findByRole('button', { name: /Check the pricing page copy/ }));
  expect(await screen.findByLabelText(/Context 75% left/)).toBeTruthy();
});
