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

// A "blank chat while sync is idle" line may be a lie: the log was built from the render where the thread opened, 1.5 s before it was written,
// when the engine had not yet been told about the thread. The fetch it then started is the thing that is still pending when the line is written.
it('transcript.blank reports the engine state at log time: a fetch started by opening the thread is in flight, not idle', async () => {
  const host = createTestHost([row('a', 'Alpha thread', [msg('a1', 'alpha first')]), row('b', 'Beta thread', [msg('b1', 'beta first')])]);
  render(<MobileApp client={host.client} viewCacheInvoke={createMemoryViewCacheInvoke()} />);
  await userEvent.click((await screen.findAllByRole('button', { name: /Alpha thread/ }))[0]);
  await screen.findByText('alpha first');
  await userEvent.click(await screen.findByRole('button', { name: 'Back to threads' }));
  host.setSilent(true);
  await userEvent.click((await screen.findAllByRole('button', { name: /Beta thread/ }))[0]);
  await screen.findByText('Loading conversation…');
  await waitFor(() => expect(info.mock.calls.some((c: unknown[]) => String(c[1]).includes('transcript.blank thread=b'))).toBe(true), { timeout: 4000 });
  const line = String(info.mock.calls.find((c: unknown[]) => String(c[1]).includes('transcript.blank thread=b'))![1]);
  expect(line).toContain('syncInFlight=true');
  host.setSilent(false);
});
