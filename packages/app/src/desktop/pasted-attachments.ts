/** Turns pasted Files into the payload of the native `stage_pasted_files` command, enforcing the same limits as the backend. */

export const MAX_PASTED_FILES = 20;
export const MAX_PASTED_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_PASTED_TOTAL_BYTES = 100 * 1024 * 1024;
/** The only image types the attachment importer recognises. */
const SNIFFED = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export type PastedPayload = { name: string; dataBase64: string };

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** Throws an Error whose message says which file broke which limit. */
export function checkPastedLimits(files: { name: string; size: number }[]) {
  if (files.length > MAX_PASTED_FILES) throw new Error(`Attach at most ${MAX_PASTED_FILES} files per message (pasted ${files.length}).`);
  let total = 0;
  for (const file of files) {
    if (file.size === 0) throw new Error(`"${file.name}" is empty.`);
    if (file.size > MAX_PASTED_FILE_BYTES) throw new Error(`"${file.name}" is ${mb(file.size)}, over the ${mb(MAX_PASTED_FILE_BYTES)} per-file limit.`);
    total += file.size;
    if (total > MAX_PASTED_TOTAL_BYTES) throw new Error(`Pasted files total ${mb(total)} by "${file.name}", over the ${mb(MAX_PASTED_TOTAL_BYTES)} limit.`);
  }
}

/** TIFF/BMP/etc. images are re-encoded as PNG so the importer recognises them; falls back to the original bytes. */
export async function toSniffableImage(file: File): Promise<File> {
  const type = file.type.toLowerCase();
  if (!type.startsWith('image/') || SNIFFED.has(type) || type === 'image/svg+xml') return file;
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width; canvas.height = bitmap.height;
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
    bitmap.close?.();
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob || !blob.size) return file;
    return new File([blob], file.name.replace(/\.[^./\\]+$/, '') + '.png', { type: 'image/png', lastModified: file.lastModified });
  } catch (e) {
    console.warn('paste: could not convert image to PNG, attaching as is', type, e);
    return file;
  }
}

function toBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the pasted file'));
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.readAsDataURL(file);
  });
}

export async function preparePastedFiles(input: File[]): Promise<PastedPayload[]> {
  checkPastedLimits(input);
  const files = await Promise.all(input.map(toSniffableImage));
  checkPastedLimits(files);
  return Promise.all(files.map(async file => ({ name: file.name, dataBase64: await toBase64(file) })));
}
