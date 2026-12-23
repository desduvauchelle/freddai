import { createContext, useContext, useEffect, useState, type RefObject } from "react";

type Renderer = { startRendering(): void; stopRendering(): void };

/** Pure decision: the Rive render loop runs only when the mascot is on screen and the page is visible. */
export const shouldRender = (onScreen: boolean, documentHidden: boolean, covered = false) => onScreen && !documentHidden && !covered;

/**
 * True for mascots inside a subtree that a native sheet covers (the retained dashboard / covered transcripts under a thread sheet). They keep their
 * Rive instance and just stop rendering; clearing the flag resumes them without re-init. Provided by MobileApp around the covered subtrees only,
 * so the sheet's own mascots keep running.
 */
export const MascotCoverContext = createContext(false);

/** Applies the decision to a Rive instance. Stopping rendering keeps animation state; starting resumes from the right time. */
export function applyRendering(rive: Renderer | null | undefined, run: boolean) {
  if (!rive) return;
  if (run) rive.startRendering(); else rive.stopRendering();
}

/**
 * True while the element intersects the viewport (and so is not under a hidden/collapsed ancestor, which is how covered
 * thread transcripts are parked) and the document is visible. Without IntersectionObserver it assumes on screen.
 */
export function useMascotActive(ref: RefObject<HTMLElement | null>): boolean {
  const [onScreen, setOnScreen] = useState(true);
  const [hidden, setHidden] = useState(() => typeof document !== "undefined" && document.visibilityState === "hidden");
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => { const last = entries[entries.length - 1]; if (last) setOnScreen(last.isIntersecting); });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  useEffect(() => {
    const change = () => setHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  }, []);
  const covered = useContext(MascotCoverContext);
  return shouldRender(onScreen, hidden, covered);
}
