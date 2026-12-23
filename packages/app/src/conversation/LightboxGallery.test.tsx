// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { GeneratedFileContext, type FileChunk } from './GeneratedFile';
import { LightboxGallery } from './LightboxGallery';
import { MessageMarkdown } from './MessageMarkdown';
import { AttachmentLabel } from '../desktop/AttachmentLabel';

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openPath: vi.fn(), openUrl: vi.fn(), revealItemInDir: vi.fn() }));

const attachment = (name: string) => ({ id: `id-${name}`, name, bytes: 1024, mime: 'image/png', sha256: 'h' });
const read = vi.fn(async (href: string, offset: number): Promise<FileChunk> => href.endsWith('.mp4')
  ? { mime: 'video/mp4', size: 3, offset, data: btoa('vid'), path: '/tmp/clip.mp4', kind: 'video' }
  : { mime: 'image/png', size: 3, offset, data: btoa(href.split('/').pop()!.slice(0, 3)), path: href });
beforeEach(() => {
  vi.mocked(invoke).mockImplementation(async (_cmd, args) => `data:image/png;base64,${(args as { id: string }).id}`);
  URL.createObjectURL = vi.fn(() => 'blob:test/1');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

// Document order: A.png (attachment), One, [video, skipped], Remote, Two.
const Messages = () => <GeneratedFileContext.Provider value={read}>
  <article><AttachmentLabel file={attachment('A.png')} /><MessageMarkdown text={'[One](/tmp/one.png)\n\n[Clip](/tmp/clip.mp4)'} /></article>
  <article><MessageMarkdown text={'![Remote](https://example.com/remote.png)\n\n[Two](/tmp/two.png)'} /></article>
</GeneratedFileContext.Provider>;
const gallery = <LightboxGallery><Messages /></LightboxGallery>;
const dialogs = () => screen.queryAllByRole('dialog');
const title = () => dialogs()[0].querySelector('[data-slot="dialog-title"]')?.textContent;
const press = (key: string, init: KeyboardEventInit = {}, target?: Element) => fireEvent.keyDown(target ?? dialogs()[0], { key, ...init });
const openOne = async () => { fireEvent.click(await screen.findByRole('button', { name: 'Open image: One' })); await screen.findByRole('dialog'); };
const openImage = async (name: string) => { fireEvent.click(await screen.findByRole('button', { name: `Open image: ${name}` })); await screen.findByRole('dialog'); };
const settle = async (expected: string) => { await waitFor(() => expect(title()).toBe(expected)); expect(dialogs()).toHaveLength(1); };

it('moves forward with ArrowRight and ArrowDown across messages, skipping video, and back with ArrowLeft and ArrowUp', async () => {
  render(gallery);
  await openOne();
  expect(title()).toBe('One');
  press('ArrowRight'); await settle('Remote');
  press('ArrowDown'); await settle('Two');
  press('ArrowLeft'); await settle('Remote');
  press('ArrowUp'); await settle('One');
  press('ArrowUp'); await settle('A.png');
  await screen.findByRole('img', { name: 'A.png' });
  expect(dialogs()[0].querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,id-A.png');
  press('ArrowRight'); await settle('One');
  expect(dialogs()[0].querySelector('img')?.getAttribute('src')).toContain('data:image/png;base64,');
});

it('does nothing at either end and stays open', async () => {
  render(gallery);
  await openImage('Two');
  press('ArrowRight'); press('ArrowDown');
  await settle('Two');
  cleanup();
  render(gallery);
  fireEvent.click(await screen.findByRole('button', { name: 'Preview A.png' }));
  await screen.findByRole('dialog');
  press('ArrowLeft'); press('ArrowUp');
  await settle('A.png');
});

it('describes the position and announces it after navigating', async () => {
  render(gallery);
  await openOne();
  expect(dialogs()[0].textContent).toContain('Image 2 of 4. Use arrow keys to move between images.');
  press('ArrowRight'); await settle('Remote');
  await waitFor(() => expect(dialogs()[0].querySelector('[aria-live="polite"]')?.textContent).toBe('Image 3 of 4: Remote'));
});

it('ignores arrows in a single-image gallery', async () => {
  render(<LightboxGallery><GeneratedFileContext.Provider value={read}><MessageMarkdown text="[Solo](/tmp/solo.png)" /></GeneratedFileContext.Provider></LightboxGallery>);
  fireEvent.click(await screen.findByRole('button', { name: 'Open image: Solo' }));
  await screen.findByRole('dialog');
  expect(dialogs()[0].textContent).not.toContain('arrow keys');
  press('ArrowRight'); press('ArrowLeft');
  await settle('Solo');
});

it('starts the next image at its default state (fresh dialog, scroll at 0)', async () => {
  render(gallery);
  await openOne();
  const first = dialogs()[0];
  Object.defineProperty(first, 'scrollTop', { value: 120, configurable: true });
  Object.defineProperty(first, 'scrollLeft', { value: 80, configurable: true });
  press('ArrowRight'); await settle('Remote');
  const next = dialogs()[0];
  expect(next).not.toBe(first);
  expect(next.scrollTop).toBe(0);
  expect(next.scrollLeft).toBe(0);
  expect(next.getAttribute('data-gallery-instant')).toBe('true');
});

it('ignores modifier keys and arrows typed into an input inside the dialog', async () => {
  render(gallery);
  await openOne();
  for (const init of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }, { shiftKey: true }]) expect(press('ArrowRight', init)).toBe(true);
  const input = document.createElement('input');
  dialogs()[0].appendChild(input);
  expect(press('ArrowRight', {}, input)).toBe(true);
  expect(press('ArrowRight', { isComposing: true } as KeyboardEventInit)).toBe(true);
  await settle('One');
  expect(press('ArrowRight')).toBe(false);
});

it('keeps handled arrows away from the page behind the lightbox', async () => {
  const spy = vi.fn();
  window.addEventListener('keydown', spy);
  try {
    render(gallery);
    await openOne();
    press('ArrowRight'); press('ArrowDown');
    await settle('Two');
    press('ArrowDown'); // end of the list, still swallowed
    expect(spy).not.toHaveBeenCalled();
    press('+', { key: '+' });
    expect(spy).toHaveBeenCalledTimes(1);
  } finally { window.removeEventListener('keydown', spy); }
});

it('closes with Escape and returns focus to the image that was originally opened', async () => {
  render(gallery);
  await openOne();
  press('ArrowRight'); await settle('Remote');
  press('ArrowRight'); await settle('Two');
  press('Escape');
  await waitFor(() => expect(dialogs()).toHaveLength(0));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open image: One' })));
});

it('returns focus to the attachment trigger that was opened first', async () => {
  render(gallery);
  const trigger = await screen.findByRole('button', { name: 'Preview A.png' });
  fireEvent.click(trigger);
  await screen.findByRole('dialog');
  press('ArrowRight'); await settle('One');
  press('Escape');
  await waitFor(() => expect(dialogs()).toHaveLength(0));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it('does not navigate from a video lightbox', async () => {
  render(gallery);
  fireEvent.click(await screen.findByRole('button', { name: 'Expand video: Clip' }));
  await screen.findByRole('dialog');
  const before = title();
  expect(press('ArrowRight')).toBe(true);
  expect(press('ArrowLeft')).toBe(true);
  expect(dialogs()).toHaveLength(1);
  expect(title()).toBe(before);
});

it('keeps separate conversations separate', async () => {
  render(<>
    <LightboxGallery><GeneratedFileContext.Provider value={read}><MessageMarkdown text="[First](/tmp/first.png)" /></GeneratedFileContext.Provider></LightboxGallery>
    <LightboxGallery><GeneratedFileContext.Provider value={read}><MessageMarkdown text="[Second](/tmp/second.png)" /></GeneratedFileContext.Provider></LightboxGallery>
  </>);
  await openImage('First');
  press('ArrowRight'); press('ArrowDown');
  await settle('First');
  cleanup();
  render(<>
    <LightboxGallery><GeneratedFileContext.Provider value={read}><MessageMarkdown text="[First](/tmp/first.png)" /></GeneratedFileContext.Provider></LightboxGallery>
    <LightboxGallery><GeneratedFileContext.Provider value={read}><MessageMarkdown text="[Second](/tmp/second.png)" /></GeneratedFileContext.Provider></LightboxGallery>
  </>);
  await openImage('Second');
  press('ArrowLeft'); press('ArrowUp');
  await settle('Second');
});

it('works as before without a provider', async () => {
  render(<GeneratedFileContext.Provider value={read}><MessageMarkdown text="[One](/tmp/one.png)  [Two](/tmp/two.png)" /></GeneratedFileContext.Provider>);
  await openOne();
  expect(press('ArrowRight')).toBe(true);
  await settle('One');
  press('Escape');
  await waitFor(() => expect(dialogs()).toHaveLength(0));
});

it('opens an image that never scrolled into view by loading it on demand', async () => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} unobserve() {} });
  try {
    render(gallery);
    expect(screen.queryByRole('button', { name: 'Open image: One' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Preview A.png' }));
    await screen.findByRole('dialog');
    press('ArrowRight');
    await settle('One');
    await waitFor(() => expect(dialogs()[0].querySelector('img')?.getAttribute('src')).toContain('data:image/png;base64,'));
    expect(read).toHaveBeenCalledWith('/tmp/one.png', 0);
  } finally { vi.unstubAllGlobals(); }
});
