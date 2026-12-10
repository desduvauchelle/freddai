import { useEffect, useState } from 'react';

const WIDE = '(min-width: 768px)';
const read = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(WIDE).matches;

/** True on tablet-width viewports (>= 768px). Mirrors the min-width media query in mobile-wide.css. */
export function useWideLayout(): boolean {
  const [wide, setWide] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(WIDE), update = () => setWide(query.matches);
    update(); query.addEventListener?.('change', update);
    return () => query.removeEventListener?.('change', update);
  }, []);
  return wide;
}
