import { useEffect, useState } from "react";

/** Keeps the last truthy `value` mounted for `ms` after it goes falsy so an exit animation can play. `leaving` is true during that window. No timer under reduced motion or without matchMedia (tests). */
export function usePresence<T>(value: T | null | undefined | false | "", ms = 160): { shown: T | null; leaving: boolean } {
  const [kept, setKept] = useState<T | null>(value ? value : null);
  const present = !!value;
  if (value && value !== kept) setKept(value);
  useEffect(() => {
    if (present) return;
    const animate = typeof matchMedia === "function" && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!animate) { setKept(null); return; }
    const timer = setTimeout(() => setKept(null), ms);
    return () => clearTimeout(timer);
  }, [present, ms]);
  return { shown: value ? value : kept, leaving: !present && kept !== null };
}
