// Pure rules that keep a conversation's transcript on screen across a sheet opening and closing, a resume and a cache-to-live swap.
// MobileApp wires them; they live here so each can be pinned by a test without rendering the app.

/**
 * Which threads carry transcripts (the engine's open set): the visible one first (an older Mac only understands one), then the embedded board chat and call
 * targets, covered sheets, and `underSheet`: the conversation a native sheet is covering (Master Chief under a project thread). Left out of the set the Mac answers
 * it unloaded, so its live updates and an active call under the sheet would stop before the sheet even closes.
 */
export function openThreadIds(input: { screen: string; selected: string; embedded?: string | null; callThread?: string | null; covered: readonly string[]; underSheet?: string | null; backgroundCall?: string | null; callCommander?: string | null }): string[] {
  const ids = [input.screen === 'conversation' ? input.selected : undefined, input.embedded ?? undefined, input.callThread ?? undefined, ...input.covered, input.underSheet ?? undefined, input.backgroundCall ?? undefined, input.callCommander ?? undefined];
  return [...new Set(ids.filter((id): id is string => !!id && !id.startsWith('outbox:')))];
}

/** The reader moved up: the offset went down while the content did not get shorter. A shorter transcript (cache swapped for live, rows removed) lowers `scrollTop` by itself. */
export function userScrolledUp(previous: { top: number; height: number }, now: { top: number; height: number }): boolean {
  return now.height >= previous.height && now.top < previous.top;
}

/** Whether scrolling near the top may page in older messages by itself: only a real upward scroll, over a transcript the Mac has confirmed and loaded. */
export function shouldAutoLoadOlder(input: { upward: boolean; scrollTop: number; error: boolean; notLive: boolean; loaded: boolean }): boolean {
  return input.upward && input.scrollTop < 160 && !input.error && !input.notLive && input.loaded;
}

/** Older pages a transcript may load by itself to fill the screen before it leaves the rest to the reader (60 messages a page). */
export const FILL_PAGE_BUDGET = 40;

/**
 * Whether to page in older messages without the reader asking, because the loaded window does not fill the screen. A window is the newest raw messages, and
 * most of them can be rows the transcript never draws (a Master Chief wake turn is one hidden notice, up to a hundred tool rows and an empty reply), so a
 * whole window can render as nothing. An unfilled screen cannot scroll, so `shouldAutoLoadOlder` never fires there: without this the reader sees a blank
 * conversation over a "Load older messages" button. A viewport with no height is not laid out (hidden, or a test without layout) and never fills.
 */
export function shouldFillViewport(input: { hasOlder: boolean; loading: boolean; error: boolean; scrollHeight: number; clientHeight: number; pages: number }): boolean {
  return input.hasOlder && !input.loading && !input.error && input.clientHeight > 0 && input.pages < FILL_PAGE_BUDGET
    && input.scrollHeight < input.clientHeight + 160;
}
