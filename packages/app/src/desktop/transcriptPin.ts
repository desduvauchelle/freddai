/** Follow content growth until the reader scrolls away. Returning to the bottom resumes following. */
export function pinTranscriptToBottom(el: HTMLElement, restore?: { distanceFromBottom: number; pinned: boolean }) {
  let following = !restore || restore.pinned;
  let previousTop = el.scrollTop;
  // A reader who left mid-transcript gets the same distance from the bottom back, and it is held (also while the transcript is
  // replaced by a refresh) until they interact.
  let restoring = !!restore && !restore.pinned;
  let wantedTop: number | null = null;
  const stopRestoring = () => { restoring = false; };
  const applyRestore = () => {
    if (!restoring || !restore) return;
    const room = el.scrollHeight - el.clientHeight;
    if (wantedTop === null) {
      if (room < restore.distanceFromBottom) return; // content not laid out yet: try again on the next resize
      wantedTop = Math.max(0, room - restore.distanceFromBottom);
    }
    if (el.scrollHeight - el.clientHeight >= wantedTop && el.scrollTop !== wantedTop) el.scrollTop = wantedTop;
    previousTop = el.scrollTop;
  };
  const onResize = () => {
    if (restoring) { applyRestore(); return; }
    if (following) {
      el.scrollTop = el.scrollHeight;
      previousTop = el.scrollTop;
    }
  };
  const scroll = () => {
    const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
    if (gap <= 2) { following = true; restoring = false; } // back at the bottom (e.g. Scroll to latest): the reader took over
    else if (el.scrollTop < previousTop) following = false;
    previousTop = el.scrollTop;
  };
  const release = () => { following = false; stopRestoring(); };
  const interact = () => stopRestoring();
  el.addEventListener("scroll", scroll, { passive: true });
  el.addEventListener("freddai:user-scroll", release);
  for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) el.addEventListener(type, interact, { passive: true });
  onResize();
  return {
    onResize,
    /** True while the reader is following the newest message. */
    isFollowing: () => following,
    dispose() {
      el.removeEventListener("scroll", scroll);
      el.removeEventListener("freddai:user-scroll", release);
      for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) el.removeEventListener(type, interact);
    },
  };
}

/** Observe both the viewport and its contents, including late image and markdown layout. */
export function observeTranscriptSize(el: HTMLElement, changed: () => void) {
  const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(changed);
  const observe = () => {
    resize?.disconnect();
    resize?.observe(el);
    for (const child of el.children) resize?.observe(child);
  };
  const mutation = new MutationObserver(records => {
    if (records.some(record => record.target === el && record.type === "childList")) observe();
    changed();
  });
  mutation.observe(el, { childList: true, subtree: true, characterData: true });
  observe();
  return () => { resize?.disconnect(); mutation.disconnect(); };
}
