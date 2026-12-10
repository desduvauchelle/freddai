/** Pure helpers for pasting files (screenshots, copied image files) into a composer. */

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/tiff': 'tiff', 'image/bmp': 'bmp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/svg+xml': 'svg', 'image/avif': 'avif',
};

type ClipboardLike = {
  files?: ArrayLike<File> | null;
  items?: ArrayLike<{ kind: string; getAsFile(): File | null }> | null;
  getData(format: string): string;
};

/** Files on the clipboard: `files` first, then `items` of kind "file" (some browsers only fill one). */
export function clipboardFiles(data: ClipboardLike | null | undefined): File[] {
  if (!data) return [];
  const direct = Array.from(data.files ?? []);
  if (direct.length) return direct;
  const out: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file) out.push(file);
  }
  return out;
}

/** The text that rides along with a file paste is "incidental" when it is empty, one URL, or just the file names
 * (Finder puts the names on the clipboard next to the files). Real text means a normal text paste. */
export function isIncidentalPasteText(text: string, files: File[]): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (!/\s/.test(trimmed) && /^(https?|file):\/\/\S+$/i.test(trimmed)) return true;
  const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const names = new Set(files.map(file => file.name));
  return lines.length > 0 && lines.every(line => names.has(line));
}

/** Browsers call every pasted bitmap `image.png`; give those a readable, numbered name. Real names are kept. */
export function namePastedFiles(files: File[]): File[] {
  const total = files.filter(isGenericName).length;
  let n = 0;
  return files.map(file => {
    if (!isGenericName(file)) return file;
    n += 1;
    const ext = EXTENSIONS[file.type.toLowerCase()] ?? (file.name.match(/\.([A-Za-z0-9]{1,5})$/)?.[1]?.toLowerCase()) ?? 'png';
    const name = `Pasted image${total > 1 || n > 1 ? ` ${n}` : ''}.${ext}`;
    return new File([file], name, { type: file.type, lastModified: file.lastModified });
  });
}

function isGenericName(file: File): boolean {
  return !file.name || /^image\.[A-Za-z0-9]+$/i.test(file.name);
}

/** The files to attach for this paste, or null when the paste should stay a normal text paste. */
export function filesToAttach(data: ClipboardLike | null | undefined): File[] | null {
  const files = clipboardFiles(data);
  if (!files.length || !data) return null;
  if (!isIncidentalPasteText(data.getData('text/plain'), files)) return null;
  return namePastedFiles(files);
}
