import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createMemoryViewCacheInvoke } from '../cache';
import { createTestHost, msg, row } from './test-companion-host';

vi.mock('../desktop/Dormouse', () => ({ Dormouse: ({ label }: { label: string }) => <span data-testid="mascot">{label}</span> }));
import { MobileApp } from './MobileApp';

beforeAll(() => { globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never; window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as never; });
let info: ReturnType<typeof vi.spyOn>;
beforeEach(() => { localStorage.clear(); vi.spyOn(console, 'warn').mockImplementation(() => {}); info = vi.spyOn(console, 'info').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('a conversation whose transcript has not arrived (slow relay) says it is loading and logs transcript.blank, never a silent empty area', async () => {
  const host = createTestHost([row('a', 'Alpha thread', [msg('a1', 'alpha first')]), row('b', 'Beta thread', [msg('b1', 'beta first')])]);
  render(<MobileApp client={host.client} viewCacheInvoke={createMemoryViewCacheInvoke()} />);
  await userEvent.click((await screen.findAllByRole('button', { name: /Alpha thread/ }))[0]);
  await screen.findByText('alpha first');
  await userEvent.click(await screen.findByRole('button', { name: 'Back to threads' }));
  // Beta was never opened and the relay is slow: the transcript is genuinely unavailable for a while.
  host.setSilent(true);
  await userEvent.click((await screen.findAllByRole('button', { name: /Beta thread/ }))[0]);
  expect(await screen.findByText('Loading conversation…')).toBeTruthy();
  await waitFor(() => expect(info.mock.calls.some((c: unknown[]) => String(c[1]).includes('transcript.blank thread=b'))).toBe(true), { timeout: 4000 });
  host.setSilent(false);
  await screen.findByText('beta first', undefined, { timeout: 4000 });
});
