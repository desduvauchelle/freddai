import { expect, it } from 'vitest';
import { checkPastedLimits, MAX_PASTED_FILE_BYTES, preparePastedFiles } from './pasted-attachments';
it('enforces count, per-file and total limits with the file named', () => {
  expect(() => checkPastedLimits(Array.from({ length: 21 }, (_, i) => ({ name: `${i}.png`, size: 1 })))).toThrow(/at most 20/);
  expect(() => checkPastedLimits([{ name: 'big.png', size: MAX_PASTED_FILE_BYTES + 1 }])).toThrow(/big\.png.*per-file/);
  expect(() => checkPastedLimits([{ name: 'z.png', size: 0 }])).toThrow(/z\.png/);
  expect(() => checkPastedLimits(Array.from({ length: 5 }, (_, i) => ({ name: `f${i}`, size: MAX_PASTED_FILE_BYTES })))).toThrow(/f4.*limit/);
});
it('encodes png files as base64 without a data URL prefix', async () => {
  const out = await preparePastedFiles([new File([new Uint8Array([104, 105])], 'Pasted image.png', { type: 'image/png' })]);
  expect(out).toEqual([{ name: 'Pasted image.png', dataBase64: 'aGk=' }]);
});
