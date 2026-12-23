// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { useLatestFn } from './use-latest-fn';

afterEach(cleanup);
it('keeps one identity and always calls the latest closure', () => {
  const seen: Array<() => string> = [];
  function Probe({ label }: { label: string }) { seen.push(useLatestFn(() => label)); return null; }
  const { rerender } = render(<Probe label="old" />);
  rerender(<Probe label="new" />);
  expect(seen[1]).toBe(seen[0]);
  expect(seen[0]()).toBe('new');
});
