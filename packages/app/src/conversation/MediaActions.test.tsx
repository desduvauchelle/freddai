// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { GeneratedFileContext } from './GeneratedFile';
import { MessageMarkdown } from './MessageMarkdown';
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
it('image Share copies the file to the clipboard and reveals it in Finder (no share-sheet plugin on desktop)', async () => {
  vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
  render(<GeneratedFileContext.Provider value={imageReader()}><MessageMarkdown text="[Design](/tmp/design.png)" /></GeneratedFileContext.Provider>);
  await screen.findByRole('img', { name: 'Design' });
  fireEvent.click(screen.getByRole('button', { name: 'Share image: Design' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('copy_media_to_clipboard', { path: '/Users/me/design.png' }));
  await waitFor(() => expect(revealItemInDir).toHaveBeenCalledWith('/Users/me/design.png'));
  expect((await screen.findByRole('status')).textContent).toContain('copied to the clipboard');
  vi.mocked(invoke).mockRejectedValue('Could not copy the file: nope');
  fireEvent.click(screen.getByRole('button', { name: 'Share image: Design' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Could not share design.png: Could not copy the file: nope');
});
it('the lightbox also has Download and Share', async () => {
  render(<GeneratedFileContext.Provider value={imageReader()}><MessageMarkdown text="[Design](/tmp/design.png)" /></GeneratedFileContext.Provider>);
  await screen.findByRole('img', { name: 'Design' });
  fireEvent.click(screen.getByRole('button', { name: 'Open image: Design' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog.querySelector('.generated-file-actions button:nth-of-type(1)')).toBeTruthy();
  expect([...dialog.querySelectorAll('button')].map(b => b.textContent)).toEqual(expect.arrayContaining(['Download', 'Share']));
});
