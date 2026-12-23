import { expect, it } from 'vitest';
import { pickDensity } from './useTitlebarDensity';

it('returns 0 when the toolbar fits at the roomiest level', () => expect(pickDensity(() => true, 4)).toBe(0));
it('returns the first level that fits', () => expect(pickDensity(level => level >= 2, 4)).toBe(2));
it('returns max when nothing fits', () => expect(pickDensity(() => false, 4)).toBe(4));
it('does not probe past the first fit', () => { const seen: number[] = []; pickDensity(l => { seen.push(l); return l === 1; }, 4); expect(seen).toEqual([0, 1]); });
