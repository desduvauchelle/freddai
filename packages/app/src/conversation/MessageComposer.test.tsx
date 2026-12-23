import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MessageComposer } from './MessageComposer';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function setup(keyboard: 'desktop' | 'adaptive' = 'desktop', coarse = false) {
  vi.stubGlobal('matchMedia', () => ({ matches: coarse }));
  const send = vi.fn(), change = vi.fn();
  render(<MessageComposer input={{ 'aria-label': 'Message', value: 'draft', onValueChange: change, keyboard }} onSend={send} tools={<button type="submit">Send</button>} />);
  return { send, change, input: screen.getByRole('textbox') };
}
it('shares submission between keyboard and send button, including steer', () => {
  const { send, input } = setup();
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect(send.mock.calls).toEqual([[false], [true], [false]]);
});
it.each([{ shiftKey: true }, { altKey: true }, { isComposing: true }, { keyCode: 229 }])('keeps newline/IME input out of the send path: %j', flags => {
  const { send, input } = setup(); fireEvent.keyDown(input, { key: 'Enter', ...flags }); expect(send).not.toHaveBeenCalled();
});
it('preserves soft Return on companion while allowing modified Enter', () => {
  const { send, input } = setup('adaptive', true);
  fireEvent.keyDown(input, { key: 'Enter' }); expect(send).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true }); expect(send).toHaveBeenCalledWith(true);
});
it('uses desktop Enter on a companion with a hardware pointer', () => {
  const { send, input } = setup('adaptive'); fireEvent.keyDown(input, { key: 'Enter' }); expect(send).toHaveBeenCalledWith(false);
});
it('keeps the drop cue mounted and toggles it with dropActive; no marching ants', () => {
  const props = { input: { 'aria-label': 'Message', value: '', onValueChange: vi.fn() }, onSend: vi.fn(), tools: null };
  const { rerender, container } = render(<MessageComposer {...props} />);
  const form = () => container.querySelector('form')!;
  // Owners without file drops (the phone composer) get no cue at all.
  expect(container.querySelector('.composer-drop-cue')).toBeNull();
  rerender(<MessageComposer {...props} dropActive={false} />);
  expect(form().hasAttribute('data-drop-active')).toBe(false);
  expect(container.querySelector('.composer-drop-cue')!.textContent).toBe('Drop to attach');
  expect(container.querySelector('.composer-drop-cue')!.getAttribute('aria-hidden')).toBe('true');
  rerender(<MessageComposer {...props} dropActive />);
  expect(form().getAttribute('data-drop-active')).toBe('true');
  expect(container.querySelector('.composer-drop-cue')!.textContent).toBe('Drop to attach');
  rerender(<MessageComposer {...props} dropActive dropCount={3} />);
  expect(container.querySelector('.composer-drop-cue')!.textContent).toBe('Drop 3 files to attach');
  expect(container.querySelector('svg.composer-ants')).toBeNull();
  expect(container.querySelector('.composer-drop-hint')).toBeNull();
});

function clipboard(files: File[], text = '') {
  return { files, items: files.map(f => ({ kind: 'file', getAsFile: () => f })), getData: (t: string) => (t === 'text/plain' ? text : '') };
}
const shot = () => new File([new Uint8Array([1, 2, 3])], 'image.png', { type: 'image/png' });
const pasteInto = (input: HTMLElement, data: ReturnType<typeof clipboard>) => fireEvent.paste(input, { clipboardData: data });
const variants: [string, (onPasteFiles?: (f: File[]) => void) => void][] = [
  ['plain textarea', onPasteFiles => { render(<MessageComposer input={{ 'aria-label': 'Message', value: '', onValueChange: vi.fn(), onPasteFiles }} onSend={vi.fn()} tools={null} />); }],
  ['suggest textarea', onPasteFiles => { render(<MessageComposer input={{ 'aria-label': 'Message', value: '', onValueChange: vi.fn(), onPasteFiles, suggestions: { context: { session: 's' }, loader: { commands: async () => [], files: async () => [] } as never } }} onSend={vi.fn()} tools={null} />); }],
];
it.each(variants)('pasting an image calls onPasteFiles and prevents the default (%s)', (_name, mount) => {
  const onPasteFiles = vi.fn(); mount(onPasteFiles);
  const notPrevented = pasteInto(screen.getByRole('textbox'), clipboard([shot()]));
  expect(notPrevented).toBe(false);
  expect(onPasteFiles).toHaveBeenCalledTimes(1);
  expect(onPasteFiles.mock.calls[0][0].map((f: File) => f.name)).toEqual(['Pasted image.png']);
});
it.each(variants)('keeps a normal text paste when real text accompanies the image (%s)', (_name, mount) => {
  const onPasteFiles = vi.fn(); mount(onPasteFiles);
  expect(pasteInto(screen.getByRole('textbox'), clipboard([shot()], 'Quarterly numbers\nQ1 10'))).toBe(true);
  expect(onPasteFiles).not.toHaveBeenCalled();
});
it.each(variants)('leaves paste alone without onPasteFiles (%s)', (_name, mount) => {
  mount(); expect(pasteInto(screen.getByRole('textbox'), clipboard([shot()]))).toBe(true);
});
it('respects a caller onPaste that already handled the event', () => {
  const onPasteFiles = vi.fn();
  render(<MessageComposer input={{ 'aria-label': 'Message', value: '', onValueChange: vi.fn(), onPasteFiles, onPaste: e => e.preventDefault() }} onSend={vi.fn()} tools={null} />);
  pasteInto(screen.getByRole('textbox'), clipboard([shot()]));
  expect(onPasteFiles).not.toHaveBeenCalled();
});
it('treats Finder file names on the clipboard as incidental text', () => {
  const onPasteFiles = vi.fn();
  render(<MessageComposer input={{ 'aria-label': 'Message', value: '', onValueChange: vi.fn(), onPasteFiles }} onSend={vi.fn()} tools={null} />);
  pasteInto(screen.getByRole('textbox'), clipboard([new File(['x'], 'a.png', { type: 'image/png' })], 'a.png'));
  expect(onPasteFiles).toHaveBeenCalledTimes(1);
});
