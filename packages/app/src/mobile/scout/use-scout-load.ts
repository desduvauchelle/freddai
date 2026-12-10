import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage } from './types';

export type ScoutLoad<T> = { status: 'loading' } | { status: 'error'; error: string } | { status: 'ready'; data: T };

/** Runs `load` on mount and whenever `reload()` is called. Errors keep the Mac's own message; nothing falls back to empty data. */
export function useScoutLoad<T>(load: () => Promise<T>, deps: readonly unknown[] = []): ScoutLoad<T> & { reload: () => void } {
  const [state, setState] = useState<ScoutLoad<T>>({ status: 'loading' });
  const [nonce, setNonce] = useState(0);
  const latest = useRef(load); latest.current = load;
  useEffect(() => {
    let cancelled = false;
    setState(old => old.status === 'ready' ? old : { status: 'loading' });
    latest.current().then(
      data => { if (!cancelled) setState({ status: 'ready', data }); },
      e => { if (!cancelled) setState({ status: 'error', error: errorMessage(e) }); },
    );
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce, ...deps]);
  return { ...state, reload: useCallback(() => setNonce(n => n + 1), []) };
}
