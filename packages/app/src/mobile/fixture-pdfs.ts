import type { FileChunk } from '../conversation/GeneratedFile';

/**
 * Simulator-fixture PDFs (fixture-pdfs/*.pdf: a 12-page US Letter report, a 6-page 16:9 deck, a corrupt file) served through the
 * fake Mac's `generatedFile`. Only reachable from fixture-client.ts, which device builds never bundle.
 */
const inlined = import.meta.glob<string>('./fixture-pdfs/*.pdf', { query: '?inline', import: 'default', eager: true });
const files = new Map(Object.entries(inlined).map(([path, url]) => [path.split('/').pop() ?? path, url.slice(url.indexOf(',') + 1)]));
const DEFAULT_CHUNK = 192 * 1024;

export const fixturePdfNames = () => [...files.keys()];

/** Serves a fixture PDF by file name the way the Mac host does: base64 chunks, `length` bytes at a time (a multiple of three). */
export async function readFixturePdf(href: string, offset: number, length?: number): Promise<FileChunk> {
  const name = href.split('/').pop() ?? href;
  const base64 = files.get(name);
  if (base64 === undefined) throw new Error(`Fixture has no file named ${name}`);
  const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  const want = Math.max(3, Math.floor((length ?? DEFAULT_CHUNK) / 3) * 3);
  const slice = bytes.subarray(offset, Math.min(bytes.length, offset + want));
  let binary = '';
  for (const b of slice) binary += String.fromCharCode(b);
  return { mime: 'application/pdf', size: bytes.length, offset, data: btoa(binary), path: `/Users/alex/Documents/${name}`, previewable: true, kind: 'pdf' };
}
