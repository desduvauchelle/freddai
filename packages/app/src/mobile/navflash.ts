// TEMPORARY DIAGNOSTIC (navflash investigation): remove with every `navflash(` call site once the Master Chief blank-on-return bug is fixed.
/**
 * Structured `[navflash]` console lines (console.info, so the iOS JS log bridge and Safari's inspector both see them; one JSON object per line, `t` = performance.now()).
 * On when ANY of: fixture build (VITE_COMPANION_FIXTURE=1), localStorage `freddai.debug.navflash` = '1' (enable on a device from Safari's inspector:
 * `localStorage.setItem('freddai.debug.navflash','1')`, then reload), or `window.__navflash = true`. Otherwise one cheap boolean check per call.
 */
const KEY = 'freddai.debug.navflash';
let cached: boolean | undefined;
export function navflashOn(): boolean {
  const w = typeof window === 'undefined' ? undefined : (window as unknown as { __navflash?: boolean });
  if (w?.__navflash) return true;
  if (cached !== undefined) return cached;
  let on = false;
  try { on = import.meta.env.VITE_COMPANION_FIXTURE === '1' || localStorage.getItem(KEY) === '1'; } catch { /* storage unavailable */ }
  return (cached = on);
}
export function navflash(event: string, detail: Record<string, unknown> = {}): void {
  if (!navflashOn()) return;
  try { console.info('[navflash]', JSON.stringify({ t: Math.round(performance.now() * 10) / 10, event, ...detail })); } catch { /* never break the app */ }
}
/** DOM facts about a scroller for commit logs: heights, scroll offset, rendered message rows, history button. */
export function navflashDom(el: HTMLElement | null | undefined): Record<string, unknown> {
  if (!navflashOn()) return {}; // call sites build the detail before `navflash` checks the switch; skip the DOM queries (and the layout reads) while off
  if (!el) return { viewport: null };
  const rows = el.querySelectorAll('[data-role]');
  let visibleRows = 0;
  rows.forEach(row => { if (!(row as HTMLElement).closest('[hidden]')) visibleRows++; });
  return { clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, scrollTop: Math.round(el.scrollTop), rows: rows.length, visibleRows, hiddenWrappers: el.querySelectorAll('div[hidden]').length, olderBtn: !!el.querySelector('.companion-history-load'), loadingMsg: !!el.querySelector('.companion-transcript-loading') };
}
