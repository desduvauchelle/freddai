import { expect, it } from 'vitest';
import { clipboardFiles, filesToAttach, isIncidentalPasteText, namePastedFiles } from './paste-files';
const f = (name: string, type = 'image/png') => new File(['x'], name, { type });
const data = (opts: { files?: File[]; items?: File[]; text?: string }) => ({
  files: opts.files ?? [],
  items: (opts.items ?? []).map(file => ({ kind: 'file', getAsFile: () => file })).concat([{ kind: 'string', getAsFile: () => null as unknown as File }]),
  getData: (t: string) => (t === 'text/plain' ? opts.text ?? '' : ''),
});
it('falls back to items when files is empty', () => {
  expect(clipboardFiles(data({ items: [f('a.png')] })).map(x => x.name)).toEqual(['a.png']);
  expect(clipboardFiles(data({ files: [f('b.png')], items: [f('c.png')] })).map(x => x.name)).toEqual(['b.png']);
  expect(clipboardFiles(null)).toEqual([]);
});
it('classifies incidental text', () => {
  const files = [f('a.png'), f('b.png')];
  expect(isIncidentalPasteText('', files)).toBe(true);
  expect(isIncidentalPasteText('  https://example.com/x.png ', files)).toBe(true);
  expect(isIncidentalPasteText('file:///Users/me/a.png', files)).toBe(true);
  expect(isIncidentalPasteText('a.png\nb.png', files)).toBe(true);
  expect(isIncidentalPasteText('a.png\r\nb.png\r\n', files)).toBe(true);
  expect(isIncidentalPasteText('hello world', files)).toBe(false);
  expect(isIncidentalPasteText('https://a.com see this', files)).toBe(false);
  expect(isIncidentalPasteText('a.png\nextra', files)).toBe(false);
});
it('renames generic pasted bitmaps by MIME and numbers repeats', () => {
  expect(namePastedFiles([f('image.png')]).map(x => x.name)).toEqual(['Pasted image.png']);
  expect(namePastedFiles([f('image.png'), f('image.png', 'image/jpeg'), f('Real.png')]).map(x => x.name)).toEqual(['Pasted image 1.png', 'Pasted image 2.jpg', 'Real.png']);
  expect(namePastedFiles([f('', 'image/webp')]).map(x => x.name)).toEqual(['Pasted image.webp']);
  expect(namePastedFiles([f('image.png'), f('image.png')]).map(x => x.name)).toEqual(['Pasted image 1.png', 'Pasted image 2.png']);
});
it('filesToAttach returns null for real text or no files', () => {
  expect(filesToAttach(data({ files: [f('image.png')] }))).toHaveLength(1);
  expect(filesToAttach(data({ files: [f('image.png')], text: 'real text' }))).toBeNull();
  expect(filesToAttach(data({ text: 'only text' }))).toBeNull();
});
