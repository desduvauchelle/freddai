import type { ScoutLoad } from '../use-scout-load';

/** Placeholder body shared by the tabs until their real screens land: loading, the real error message, or a count line. */
export function CountLine<T>({ load, count, label }: { load: ScoutLoad<T>; count: (data: T) => string; label: string }) {
  if (load.status === 'loading') return <p role="status" className="companion-scout-status">Loading {label}…</p>;
  if (load.status === 'error') return <p role="alert" className="companion-scout-error">{load.error}</p>;
  return <p className="companion-scout-count">{count(load.data)}</p>;
}
