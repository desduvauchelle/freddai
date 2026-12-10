/**
 * Keep a freshly opened thread transcript pinned to the bottom while it settles.
 * Messages can arrive after mount and images/markdown grow after the first paint, so a single
 * scroll on open lands at the top. Re-pin on every content resize until the user takes over
 * (wheel, touch, key, pointer) or the content has been stable for `settleMs`.
 */
export function pinTranscriptToBottom(el: HTMLElement, settleMs = 1500): { onResize: () => void; dispose: () => void } {
  let pinned = true;
  let timer: number | undefined;
  const toBottom = () => { el.scrollTop = el.scrollHeight; };
  const release = () => { pinned = false; window.clearTimeout(timer); };
  const arm = () => { window.clearTimeout(timer); timer = window.setTimeout(release, settleMs); };
  // `freddai:user-scroll` is a programmatic jump (quote block -> original message): it hands the scroll to the person like a wheel would.
  const events = ["wheel", "touchstart", "keydown", "pointerdown", "freddai:user-scroll"] as const;
  for (const name of events) el.addEventListener(name, release, { passive: true });
  toBottom();
  // A thread whose messages haven't arrived yet doesn't overflow: wait for content before the settle clock starts.
  if (el.scrollHeight > el.clientHeight) arm();
  return {
    onResize: () => { if (!pinned) return; toBottom(); if (el.scrollHeight > el.clientHeight) arm(); },
    dispose: () => { release(); for (const name of events) el.removeEventListener(name, release); },
  };
}
