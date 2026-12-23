import { useEffect } from 'react';
import type { CompanionClient } from './companion';
import { setCallPresence as setNativeCallPresence } from './native-shell';

/** The Mac keeps a 45 s lease per beat; re-sending every 15 s survives two lost beats. */
export const CALL_PRESENCE_BEAT_MS = 15_000;

/**
 * While `thread` is the thread of a live Master Chief call, tells the Mac (composer op `call_presence`, `{ thread_id, active }`)
 * so it stops that thread's pushes, and tells the native shell so iOS shows no foreground banner for it.
 * Beats at once and every 15 s; `active: false` on end, thread change, unmount and `pagehide`.
 * A failed send (e.g. an older Mac that does not know the op) is warned once per call as `call_presence.send_failed` and never touches the call.
 * A phone that loses the network is covered by the Mac's lease expiring.
 */
export function useCallPresence(client: Pick<CompanionClient, 'callPresence'>, thread: string | null | undefined): void {
  const send = client.callPresence;
  useEffect(() => {
    if (!thread || !send) return;
    let warned = false;
    const post = (active: boolean) => {
      try {
        Promise.resolve(send.call(client, thread, active)).catch(e => warn(e));
      } catch (e) { warn(e); }
    };
    const warn = (e: unknown) => {
      if (warned) return;
      warned = true;
      const status = (e as { status?: unknown } | null)?.status;
      console.warn('[call]', 'call_presence.send_failed', { thread, status: status ?? null, error: e instanceof Error ? e.message : String(e) });
    };
    const native = (id: string | null) => { void setNativeCallPresence(id).catch(e => console.warn('[call]', 'call_presence.native_failed', { error: e instanceof Error ? e.message : String(e) })); };
    native(thread);
    post(true);
    const timer = setInterval(() => post(true), CALL_PRESENCE_BEAT_MS);
    const onHide = () => post(false);
    window.addEventListener('pagehide', onHide);
    return () => {
      clearInterval(timer);
      window.removeEventListener('pagehide', onHide);
      post(false);
      native(null);
    };
  }, [send, thread]); // eslint-disable-line react-hooks/exhaustive-deps
}
