// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prefersReducedMotion, scrollBehavior } from './scroll-behavior';

afterEach(() => vi.unstubAllGlobals());
const media = (reduced: boolean) => vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduced && query.includes('prefers-reduced-motion: reduce'), media: query }));

describe('scrollBehavior', () => {
  it('scrolls smoothly by default', () => { media(false); expect(prefersReducedMotion()).toBe(false); expect(scrollBehavior()).toBe('smooth'); });
  it('jumps instantly under Reduce Motion', () => { media(true); expect(prefersReducedMotion()).toBe(true); expect(scrollBehavior()).toBe('auto'); });
  it('accepts an explicit preference', () => { expect(scrollBehavior(true)).toBe('auto'); expect(scrollBehavior(false)).toBe('smooth'); });
});
