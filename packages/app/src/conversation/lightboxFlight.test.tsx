// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoke } from '@tauri-apps/api/core';
import { GeneratedFileContext, type FileChunk } from './GeneratedFile';
import { LightboxGallery } from './LightboxGallery';
import { MessageMarkdown } from './MessageMarkdown';
import { AttachmentLabel } from '../desktop/AttachmentLabel';
import { computeFlip } from './lightboxFlight';

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openPath: vi.fn(), openUrl: vi.fn(), revealItemInDir: vi.fn() }));
vi.mock('../desktop/satellite', () => ({ useSatelliteMode: () => false }));
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

type Call = { target: Element; keyframes: Keyframe[]; options: KeyframeAnimationOptions };
let calls: Call[] = [];
let thumbRect = { left: 100, top: 200, width: 120, height: 60 };
const stageRect = { left: 0, top: 56, width: 480, height: 240 };
const asRect = (r: { left: number; top: number; width: number; height: number }) => ({ ...r, right: r.left + r.width, bottom: r.top + r.height, x: r.left, y: r.top, toJSON: () => r }) as DOMRect;
const reducedMotion = (on: boolean) => { window.matchMedia = ((query: string) => ({ matches: on && query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia; };

beforeEach(() => {
  calls = []; thumbRect = { left: 100, top: 200, width: 120, height: 60 };
  vi.mocked(invoke).mockImplementation(async (_cmd, args) => `data:image/png;base64,${(args as { id: string }).id}`);
  Object.defineProperty(Element.prototype, 'animate', { configurable: true, writable: true, value: function (this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) { calls.push({ target: this, keyframes, options }); return { finished: Promise.resolve(), cancel: vi.fn() }; } });
  Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => true });
  Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get: () => 480 });
  Element.prototype.getBoundingClientRect = function (this: Element) { return asRect(this.closest('[data-slot="dialog-content"]') ? stageRect : thumbRect); };
  reducedMotion(false);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); delete (Element.prototype as { animate?: unknown }).animate; delete (window as { matchMedia?: unknown }).matchMedia; });

const read = vi.fn(async (href: string, offset: number): Promise<FileChunk> => ({ mime: 'image/png', size: 3, offset, data: btoa(href.split('/').pop()!.slice(0, 3)), path: href }));
const attachment = (name: string) => ({ id: `id-${name}`, name, bytes: 1024, mime: 'image/png', sha256: 'h' });
const Messages = () => <GeneratedFileContext.Provider value={read}>
  <article><AttachmentLabel file={attachment('A.png')} /><MessageMarkdown text={'[One](/tmp/one.png)'} /></article>
  <article><MessageMarkdown text={'![Remote](https://example.com/remote.png)\n\n[Two](/tmp/two.png)'} /></article>
</GeneratedFileContext.Provider>;
const gallery = <LightboxGallery><Messages /></LightboxGallery>;
const dialogs = () => screen.queryAllByRole('dialog');
const title = () => dialogs()[0]?.querySelector('[data-slot="dialog-title"]')?.textContent;
const settle = async (expected: string) => { await waitFor(() => expect(title()).toBe(expected)); expect(dialogs()).toHaveLength(1); };
const openImage = async (name: string) => { fireEvent.click(await screen.findByRole('button', { name: `Open image: ${name}` })); await screen.findByRole('dialog'); };
const lightboxImg = () => dialogs()[0].querySelector('.generated-lightbox-stage img')!;
const transformCalls = () => calls.filter(c => c.keyframes.some(k => 'transform' in k));
const toolbar = () => within(dialogs()[0]).getByRole('toolbar', { name: 'Image actions' });

it('computeFlip maps the final rect onto the thumbnail rect (top-left origin, uniform scale)', () => {
  expect(computeFlip({ left: 10, top: 20, width: 100, height: 50 }, { left: 0, top: 0, width: 400, height: 200 })).toMatchObject({ x: 10, y: 20, scale: .25, transform: 'translate(10px, 20px) scale(0.25)' });
  // A thumbnail with another aspect ratio keeps the image undistorted and centred in it.
  expect(computeFlip({ left: 0, top: 0, width: 100, height: 100 }, { left: 0, top: 0, width: 400, height: 200 })).toMatchObject({ x: 0, y: 25, scale: .25 });
  expect(computeFlip({ left: 50, top: 40, width: 200, height: 100 }, { left: 50, top: 40, width: 200, height: 100 })).toMatchObject({ x: 0, y: 0, scale: 1 });
});

it('open: the lightbox image flies from the thumbnail rect with a FLIP transform, and is hidden until then', async () => {
  render(gallery);
  await openImage('One');
  const flights = transformCalls().filter(c => c.target === lightboxImg());
  expect(flights).toHaveLength(1);
  const { keyframes, options } = flights[0];
  expect(keyframes[0].transform).toBe(computeFlip(thumbRect, stageRect).transform);
  expect(keyframes[1].transform).toBe('none');
  expect(options).toMatchObject({ duration: 280, easing: 'cubic-bezier(.2,.8,.2,1)' });
  expect((lightboxImg() as HTMLElement).style.opacity).toBe('');
  expect(dialogs()[0].querySelector('[data-flight-backdrop]')).toBeTruthy();
});

it('reduced motion: open and close are opacity fades with no transform keyframes', async () => {
  reducedMotion(true);
  render(gallery);
  await openImage('One');
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.filter(c => c.target === lightboxImg()).every(c => c.keyframes.every(k => 'opacity' in k && !('transform' in k)))).toBe(true);
  expect(calls.every(c => (c.options.duration as number) <= 120)).toBe(true);
  fireEvent.keyDown(dialogs()[0], { key: 'Escape' });
  await waitFor(() => expect(dialogs()).toHaveLength(0));
  expect(transformCalls()).toHaveLength(0);
});

it('Escape flies back to the thumbnail, then closes and returns focus to the trigger', async () => {
  render(gallery);
  const trigger = await screen.findByRole('button', { name: 'Open image: One' });
  await openImage('One');
  calls = [];
  fireEvent.keyDown(dialogs()[0], { key: 'Escape' });
  expect(dialogs()).toHaveLength(1); // still open while the reverse flight runs
  const back = transformCalls().find(c => c.target === lightboxImg())!;
  expect(back.keyframes[1].transform).toBe(computeFlip(thumbRect, stageRect).transform);
  expect(back.options).toMatchObject({ duration: 220, fill: 'forwards' });
  await waitFor(() => expect(dialogs()).toHaveLength(0));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it('close without a usable thumbnail (off screen or zero size) fades and scales out instead of flying', async () => {
  render(gallery);
  await openImage('One');
  calls = [];
  thumbRect = { left: 100, top: 5000, width: 120, height: 60 }; // scrolled far away
  fireEvent.keyDown(dialogs()[0], { key: 'Escape' });
  const out = calls.find(c => c.target === lightboxImg())!;
  expect(out.keyframes[1]).toMatchObject({ opacity: 0, transform: 'scale(.96)' });
  expect((lightboxImg() as HTMLElement).style.transformOrigin).toBe('center'); // top-left would drift the image
  await waitFor(() => expect(dialogs()).toHaveLength(0));
  cleanup();
  render(gallery);
  await openImage('One');
  calls = [];
  thumbRect = { left: 0, top: 0, width: 0, height: 0 };
  fireEvent.keyDown(dialogs()[0], { key: 'Escape' });
  expect(calls.find(c => c.target === lightboxImg())!.keyframes[1]).toMatchObject({ opacity: 0, transform: 'scale(.96)' });
  await waitFor(() => expect(dialogs()).toHaveLength(0));
});

it('the X button closes through the same reverse flight', async () => {
  render(gallery);
  await openImage('One');
  calls = [];
  fireEvent.click(within(dialogs()[0]).getByRole('button', { name: 'Close' }));
  expect(transformCalls().some(c => c.target === lightboxImg())).toBe(true);
  await waitFor(() => expect(dialogs()).toHaveLength(0));
});

it('arrow navigation does not fly: the next image appears as is', async () => {
  render(gallery);
  await openImage('One');
  calls = [];
  fireEvent.keyDown(dialogs()[0], { key: 'ArrowRight' });
  await settle('Remote');
  expect(calls.filter(c => c.target === lightboxImg())).toHaveLength(0);
  expect((lightboxImg() as HTMLElement).style.opacity).toBe('');
});

it('toolbar: counter, prev/next navigate, disabled at the ends, with tooltips and aria-labels', async () => {
  render(gallery);
  await openImage('One');
  expect(toolbar().textContent).toContain('2 / 4');
  const prev = within(toolbar()).getByRole('button', { name: 'Previous image' });
  const next = within(toolbar()).getByRole('button', { name: 'Next image' });
  fireEvent.focus(next);
  expect((await screen.findAllByText('Next image (→)')).length).toBeGreaterThan(0);
  fireEvent.click(next); await settle('Remote');
  fireEvent.click(within(toolbar()).getByRole('button', { name: 'Next image' })); await settle('Two');
  expect((within(toolbar()).getByRole('button', { name: 'Next image' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(within(toolbar()).getByRole('button', { name: 'Previous image' })); await settle('Remote');
  fireEvent.click(within(toolbar()).getByRole('button', { name: 'Previous image' })); await settle('One');
  fireEvent.click(within(toolbar()).getByRole('button', { name: 'Previous image' })); await settle('A.png');
  expect((within(toolbar()).getByRole('button', { name: 'Previous image' }) as HTMLButtonElement).disabled).toBe(true);
  void prev;
});

it('toolbar: arrow keys still navigate while a toolbar button has focus', async () => {
  render(gallery);
  await openImage('One');
  const download = within(toolbar()).getByRole('button', { name: 'Download' });
  download.focus();
  fireEvent.keyDown(download, { key: 'ArrowRight' });
  await settle('Remote');
  const again = within(toolbar()).getByRole('button', { name: 'Download' });
  again.focus();
  fireEvent.keyDown(again, { key: 'ArrowLeft' });
  await settle('One');
});

it('toolbar: no prev/next/counter for a single image, and every button has an aria-label', async () => {
  render(<LightboxGallery><GeneratedFileContext.Provider value={read}><MessageMarkdown text="[Solo](/tmp/solo.png)" /></GeneratedFileContext.Provider></LightboxGallery>);
  await openImage('Solo');
  expect(within(toolbar()).queryByRole('button', { name: 'Next image' })).toBeNull();
  expect(within(toolbar()).queryByRole('button', { name: 'Previous image' })).toBeNull();
  expect(toolbar().textContent).not.toMatch(/\d \/ \d/);
  for (const b of dialogs()[0].querySelectorAll('button')) expect(b.getAttribute('aria-label')).toBeTruthy();
  fireEvent.focus(within(toolbar()).getByRole('button', { name: 'Copy image' }));
  expect((await screen.findAllByText('Copy image')).length).toBeGreaterThan(0);
  expect(within(dialogs()[0]).getByRole('button', { name: 'Close' })).toBeTruthy();
});

it('attachment lightbox uses the same shell: navigation group, backdrop, flight, and no Copy image unless it can work', async () => {
  render(gallery);
  fireEvent.click(await screen.findByRole('button', { name: 'Preview A.png' }));
  await screen.findByRole('dialog');
  await waitFor(() => expect(lightboxImg()).toBeTruthy());
  expect(toolbar().textContent).toContain('1 / 4');
  expect(dialogs()[0].querySelector('[data-flight-backdrop]')).toBeTruthy();
  expect(transformCalls().some(c => c.target === lightboxImg())).toBe(true);
  // jsdom has no ClipboardItem: a Copy image button here would fail by design, so it is not offered.
  expect(within(toolbar()).queryByRole('button', { name: 'Copy image' })).toBeNull();
  await userEvent.setup().keyboard('{Escape}');
  await waitFor(() => expect(dialogs()).toHaveLength(0));
});

it('a single Escape closes the lightbox even while a toolbar tooltip is showing', async () => {
  render(gallery);
  await openImage('One');
  const download = within(toolbar()).getByRole('button', { name: 'Download' });
  download.focus();
  fireEvent.focus(download);
  expect((await screen.findAllByText('Download')).length).toBeGreaterThan(0); // the tooltip
  fireEvent.keyDown(document.activeElement ?? download, { key: 'Escape' });
  await waitFor(() => expect(dialogs()).toHaveLength(0));
});

it('hosted image that fails at full size keeps the lightbox open with the error and link actions, and focus never lands on body', async () => {
  render(<LightboxGallery><MessageMarkdown text="https://x.test/a.png" /></LightboxGallery>);
  const trigger = await screen.findByRole('button', { name: 'Open image: a.png' });
  await openImage('a.png');
  fireEvent.error(lightboxImg());
  expect((await within(dialogs()[0]).findByRole('alert')).textContent).toContain('could not be loaded');
  expect(within(toolbar()).getByRole('button', { name: 'Open link in browser' })).toBeTruthy();
  expect(within(toolbar()).queryByRole('button', { name: 'Download' })).toBeNull();
  fireEvent.keyDown(dialogs()[0], { key: 'Escape' });
  await waitFor(() => expect(dialogs()).toHaveLength(0));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it('when the thumbnail was replaced by an error, focus falls back to the message, not body', async () => {
  render(<LightboxGallery><MessageMarkdown text="https://x.test/a.png" /></LightboxGallery>);
  await openImage('a.png');
  fireEvent.error(document.querySelector('.generated-thumb-button img')!);
  await waitFor(() => expect(dialogs()).toHaveLength(0));
  await waitFor(() => expect(document.activeElement).not.toBe(document.body));
});
