import { useCallback, useRef } from 'react';

/** A function with one identity for the life of the component that always calls the latest closure passed in (so memoised children keep bailing out while the handler still sees current state). */
export function useLatestFn<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}
