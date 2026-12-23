const FENCE = /^[ \t]*(```|~~~)/;
const IMAGE_LINE = /^[ \t]*!\[[^\]]*\]\([^)]*\)[ \t]*$/;

/** Visual proof first: lines that are only an image move to the top, in order; everything else keeps its order. */
export function hoistImages(text: string): string {
  const lines = text.split('\n');
  const images: string[] = [], rest: string[] = [];
  let fenced = false;
  for (const line of lines) {
    if (FENCE.test(line)) fenced = !fenced;
    if (!fenced && IMAGE_LINE.test(line)) images.push(line.trim()); else rest.push(line);
  }
  if (!images.length || (images.length && rest.every(l => !l.trim()))) return text;
  return [...images.join('\n\n').split('\n'), '', ...rest].join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
