import { scopedKey } from './outbox';

/** Per-thread unsent text, keyed by thread id ('new' for the new-thread composer). Persisted per paired Mac. */
export const DRAFTS_KEY = 'freddai.companion.drafts';
export type Drafts = Record<string, string>;

function parse(raw: string | null): Drafts {
  try {
    const value: unknown = JSON.parse(raw || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, text]) => typeof text === 'string')) as Drafts;
  } catch { return {}; }
}

/**
 * Drafts for the Mac this phone is paired with. Before the key was scoped, drafts lived under the bare key; that value is moved
 * into the current scope once (existing scoped entries win) and the bare key is deleted, so it can never leak to another Mac after re-pairing.
 */
export function readDrafts(): Drafts {
  try {
    const key = scopedKey(DRAFTS_KEY);
    const scoped = parse(localStorage.getItem(key));
    if (key === DRAFTS_KEY) return scoped; // not paired yet: the bare key is the only one there is
    const legacy = localStorage.getItem(DRAFTS_KEY);
    if (legacy === null) return scoped;
    const merged = { ...parse(legacy), ...scoped };
    localStorage.setItem(key, JSON.stringify(merged));
    localStorage.removeItem(DRAFTS_KEY);
    return merged;
  } catch { return {}; }
}

/** `omit` keys (private threads, the private new-thread composer) are never written; whatever was stored under them before stays as it was. */
export function writeDrafts(drafts: Drafts, omit: readonly string[] = []) {
  try {
    let out = drafts;
    if (omit.length && omit.some(key => key in drafts)) {
      const stored = parse(localStorage.getItem(scopedKey(DRAFTS_KEY)));
      out = Object.fromEntries(Object.entries(drafts).filter(([key]) => !omit.includes(key)));
      for (const key of omit) if (key in stored) out[key] = stored[key];
    }
    localStorage.setItem(scopedKey(DRAFTS_KEY), JSON.stringify(out));
  } catch { /* Keep drafts in memory if storage is full. */ }
}

/** A native composer text change filed under the thread it was typed in. Returns the same object when nothing changes. */
export function applyNativeDraft(old: Drafts, update: { thread: string; text: string }): Drafts {
  if ((old[update.thread] ?? '') === update.text) return old;
  return { ...old, [update.thread]: update.text };
}
