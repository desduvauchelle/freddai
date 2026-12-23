// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoke } from '@tauri-apps/api/core';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { GeneratedFileContext } from './GeneratedFile';
import { MessageMarkdown } from './MessageMarkdown';
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openPath: vi.fn(), openUrl: vi.fn(), revealItemInDir: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../desktop/satellite', () => ({ useSatelliteMode: () => false }));
afterEach(cleanup);

const imageReader = () => vi.fn().mockResolvedValue({ mime: 'image/png', size: 3, offset: 0, data: btoa('abc'), path: '/Users/me/design.png' });
it('image hover buttons: Download saves into Downloads with a visible confirmation, and failures are loud', async () => {
  vi.mocked(invoke).mockImplementation(async (cmd: string) => cmd === 'save_media_to_downloads' ? '/Users/me/Downloads/design.png' : true);
  render(<GeneratedFileContext.Provider value={imageReader()}><MessageMarkdown text="[Design](/tmp/design.png)" /></GeneratedFileContext.Provider>);
  await screen.findByRole('img', { name: 'Design' });
  fireEvent.click(screen.getByRole('button', { name: 'Download image: Design' }));
  expect((await screen.findByRole('status')).textContent).toContain('Saved to Downloads: design.png');
  expect(invoke).toHaveBeenCalledWith('save_media_to_downloads', { path: '/Users/me/design.png' });
  fireEvent.click(screen.getByRole('button', { name: 'Show' }));
  expect(revealItemInDir).toHaveBeenCalledWith('/Users/me/Downloads/design.png');
  vi.mocked(invoke).mockRejectedValue('disk full');
  fireEvent.click(screen.getByRole('button', { name: 'Download image: Design' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Could not download design.png: disk full');
});
it('image Copy image puts the file on the clipboard and does NOT reveal it in Finder; failures are loud', async () => {
  vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
  vi.mocked(revealItemInDir).mockClear();
  render(<GeneratedFileContext.Provider value={imageReader()}><MessageMarkdown text="[Design](/tmp/design.png)" /></GeneratedFileContext.Provider>);
  await screen.findByRole('img', { name: 'Design' });
  expect(screen.queryByRole('button', { name: 'Share image: Design' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Copy image: Design' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('copy_media_to_clipboard', { path: '/Users/me/design.png' }));
  expect((await screen.findByRole('status')).textContent).toContain('Image copied to the clipboard');
  expect(revealItemInDir).not.toHaveBeenCalled();
  vi.mocked(invoke).mockRejectedValue('Could not copy the file: nope');
  fireEvent.click(screen.getByRole('button', { name: 'Copy image: Design' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Could not copy design.png: Could not copy the file: nope');
});
it('the lightbox toolbar has Download, Copy image and Open, plus a More menu; Copy image does not reveal', async () => {
  vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
  vi.mocked(revealItemInDir).mockClear();
  render(<GeneratedFileContext.Provider value={imageReader()}><MessageMarkdown text="[Design](/tmp/design.png)" /></GeneratedFileContext.Provider>);
  await screen.findByRole('img', { name: 'Design' });
  fireEvent.click(screen.getByRole('button', { name: 'Open image: Design' }));
  const dialog = await screen.findByRole('dialog');
  const toolbar = within(dialog).getByRole('toolbar', { name: 'Image actions' });
  expect([...toolbar.querySelectorAll('button')].map(b => b.getAttribute('aria-label'))).toEqual(['Download', 'Copy image', 'Open in default app', 'More actions']);
  fireEvent.click(within(toolbar).getByRole('button', { name: 'Copy image' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('copy_media_to_clipboard', { path: '/Users/me/design.png' }));
  expect(revealItemInDir).not.toHaveBeenCalled();
  expect(await within(dialog).findByText('Image copied to the clipboard')).toBeTruthy();
  await userEvent.setup().click(within(toolbar).getByRole('button', { name: 'More actions' }));
  const menu = await screen.findByRole('menu');
  expect(menu.textContent).toContain('/Users/me/design.png');
  expect([...menu.querySelectorAll('[role="menuitem"]')].map(i => i.textContent)).toEqual(['Open in default app', 'Reveal in Finder', 'Copy path']); // The first is display:none above 480px (CSS); on narrow screens it replaces the bar button.
  fireEvent.click(screen.getByRole('menuitem', { name: 'Reveal in Finder' }));
  await waitFor(() => expect(revealItemInDir).toHaveBeenCalledWith('/Users/me/design.png'));
});
it('hosted images are labelled by capability: Copy link without navigator.share, Share… with it', async () => {
  const hosted = () => render(<MessageMarkdown text="https://x.test/a.png" />);
  hosted();
  expect(typeof navigator.share).toBe('undefined');
  expect(screen.getByRole('button', { name: 'Copy link to image: a.png' })).toBeTruthy();
  cleanup();
  Object.defineProperty(navigator, 'share', { value: vi.fn().mockResolvedValue(undefined), configurable: true });
  try {
    hosted();
    expect(screen.getByRole('button', { name: 'Share image: a.png' }).getAttribute('title')).toBe('Share…');
    fireEvent.click(screen.getByRole('button', { name: 'Open image: a.png' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Share…' })).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Copy link' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Share…' }));
    await waitFor(() => expect(navigator.share).toHaveBeenCalledWith({ url: 'https://x.test/a.png', title: 'a.png' }));
  } finally { delete (navigator as { share?: unknown }).share; }
});
