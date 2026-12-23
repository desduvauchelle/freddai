import { isValidElement, useRef } from "react";

/** Returns the previous array while the new one has the same elements (same identity, same order), so memoised consumers do not see a "change" for a freshly filtered copy. */
export function useStableList<L extends readonly unknown[] | undefined>(list: L): L {
  const last = useRef(list);
  const prev = last.current;
  if (prev !== list && prev && list && prev.length === list.length && prev.every((item, i) => Object.is(item, list[i]))) return prev;
  last.current = list;
  return list;
}

/** Same for a Set: the previous instance while the members are unchanged. */
export function useStableSet<T>(set: ReadonlySet<T> | undefined): ReadonlySet<T> | undefined {
  const last = useRef(set);
  const prev = last.current;
  if (prev !== set && prev && set && prev.size === set.size && [...set].every(item => prev.has(item))) return prev;
  last.current = set;
  return set;
}

const isPlain = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * Structural equality for the props of a memoised tile: plain objects, arrays and React elements compare by content; two functions always compare equal.
 * Only valid when every function prop forwards to the latest host callback (see `live` in HomeView), so an older closure behaves like the newest one.
 */
export function looseEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a === "function" && typeof b === "function") return true;
  if (depth > 8 || typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => looseEqual(item, b[i], depth + 1));
  if (isValidElement(a)) {
    if (!isValidElement(b) || a.type !== b.type || a.key !== b.key) return false;
    return looseEqual(a.props, b.props, depth + 1);
  }
  if (!isPlain(a) || !isPlain(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(key => Object.hasOwn(b, key) && looseEqual(a[key], b[key], depth + 1));
}
