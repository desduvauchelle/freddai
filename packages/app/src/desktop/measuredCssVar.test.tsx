import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useHeightCssVar } from './measuredCssVar';
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function Strip() { const ref = useHeightCssVar('--statusbar-height'); return <footer ref={ref} />; }
it('publishes the element height as a CSS variable, follows resizes, and clears on unmount', () => {
  const callbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal('ResizeObserver', class { constructor(cb: ResizeObserverCallback) { callbacks.push(cb); } observe() {} unobserve() {} disconnect() {} });
  let height = 60;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ height }) as DOMRect);
  const { unmount } = render(<Strip />);
  const read = () => document.documentElement.style.getPropertyValue('--statusbar-height');
  expect(read()).toBe('60px');
  height = 28; callbacks.forEach(cb => cb([], {} as ResizeObserver));
  expect(read()).toBe('28px');
  unmount();
  expect(read()).toBe('');
});
