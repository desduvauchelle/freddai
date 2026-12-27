import { usageErrorSummary, usageSummary, type UsageWindowKind } from '../desktop/usage';
import { currentWindows } from '../desktop/useAccountUsage';
import { providerNames } from '../desktop/accountProviders';
import type { CompanionProductUsage } from './companion';

/**
 * Settings > Usage: one entry per assistant account configured on the Mac, across providers.
 * Readings come from the paired Mac's snapshot (`productUsage`, refreshed there in the background); nothing is fetched here.
 * A missing reading is never shown as a number, and raw provider errors are never shown (they can carry response bodies).
 */
export type SettingsUsageState = 'current' | 'stale' | 'signed-out' | 'unavailable' | 'retrieving' | 'unmetered';
export type SettingsUsageWindow = { key: string; label: string; /** 0-100 left, or null when the provider did not report it. */ remaining: number | null; percent: string; reset: string };
export type SettingsUsageAccount = {
  id: string; name: string; product: string; color: string; state: SettingsUsageState;
  /** Turned off on the Mac: still configured, not used for new work. */
  disabled: boolean;
  /** Short tag next to the name for anything but a current reading. */
  badge: string | null;
  /** One sentence when there are no percentages to show, or why the reading is old. */
  status: string | null;
  windows: SettingsUsageWindow[];
  /** "Updated 2m ago" / "Last known reading · 3h old"; null without a reading. */
  freshness: string | null;
  /** Everything above as one spoken sentence. */
  spoken: string;
};

type AccountRef = { id: string; name: string; provider: string; disabled?: boolean };
const STALE_AFTER = 300000;

function age(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 2880) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

function resetText(resetText: string, relative: string): string {
  if (resetText === 'reset unknown') return 'No reset time reported';
  if (resetText === 'resetting now') return 'Resetting now';
  return `${resetText.replace(/^r/, 'R')} · in ${relative}`;
}

/** The provider's label plus the kind of window when the label alone does not say it ("All models" is a weekly window). */
function windowName(label: string, kind: UsageWindowKind): string {
  if (kind === 'weekly' && !/week/i.test(label)) return `${label} · weekly`;
  if (kind === 'session' && !/session/i.test(label)) return `${label} · session`;
  return label;
}

export function settingsUsageAccounts(products: CompanionProductUsage[] = [], accounts: AccountRef[] = [], now = Date.now()): SettingsUsageAccount[] {
  const known = new Map(accounts.map(a => [a.id, a]));
  const listed = new Set(products.map(p => p.id));
  // The Mac's order first; an account the usage list does not carry yet still gets a row.
  const all: (CompanionProductUsage & { missing?: boolean })[] = [...products, ...accounts.filter(a => !listed.has(a.id)).map(a => ({ id: a.id, name: a.name, provider: a.provider, color: '', usage: null, error: null, missing: true }))];
  return all.map(account => {
    const product = providerNames[account.provider] || account.provider;
    const disabled = !!known.get(account.id)?.disabled;
    const base = { id: account.id, name: account.name, product, color: account.color, disabled };
    const finish = (rest: Omit<SettingsUsageAccount, keyof typeof base | 'spoken'>): SettingsUsageAccount => {
      const parts = [`${product}, ${account.name}`, disabled ? 'turned off on your Mac' : '', rest.badge || '',
        ...rest.windows.map(w => `${w.label}: ${w.percent}, ${w.reset}`), rest.status || '', rest.freshness || ''];
      return { ...base, ...rest, spoken: parts.filter(Boolean).join('. ') };
    };
    if (account.provider === 'ollama') return finish({ state: 'unmetered', badge: null, status: 'Unlimited. Runs on your Mac, no usage limit.', windows: [], freshness: null });
    if (account.provider === 'openrouter') return finish({ state: 'unmetered', badge: null, status: 'Pay per use. Billed by OpenRouter, no usage limit to show.', windows: [], freshness: null });
    const usage = account.usage || null;
    const error = account.error || null;
    const problem = error ? usageErrorSummary(error, account.provider) : null;
    if (problem?.startsWith('Sign-in expired')) {
      return finish({ state: 'signed-out', badge: 'Signed out', status: 'Signed out. Sign in to this account again on your Mac to see its usage.', windows: [], freshness: null });
    }
    if (!usage) {
      if (!error) return finish({ state: 'retrieving', badge: 'Waiting', status: 'No reading yet. Waiting for your Mac to check this account.', windows: [], freshness: null });
      const text = problem === 'Usage not supported' ? 'This provider does not report usage.'
        : problem === 'Usage check paused · agent works' ? 'The usage check is paused by the provider. The account still works.'
        : problem === 'Usage not reported right now' ? 'The provider is not reporting usage right now.'
        : problem === 'Usage timed out' ? 'The usage check timed out. Your Mac will try again.'
        : 'The usage check failed. Your Mac will try again.';
      return finish({ state: 'unavailable', badge: 'Unavailable', status: `Usage unavailable. ${text}`, windows: [], freshness: null });
    }
    const stale = !!error || now - usage.checked_at > STALE_AFTER;
    // An old reading says nothing about a window that has reset since.
    const lines = usageSummary(currentWindows(usage.windows, stale, now), now).lines;
    const windows = lines.map((l, i) => ({ key: `${i}:${l.label}`, label: windowName(l.label, l.kind), remaining: l.remaining,
      percent: l.remaining === null ? 'Not reported' : `${Math.round(l.remaining)}% left`, reset: resetText(l.resetText, l.relativeReset) }));
    const checked = age(now - usage.checked_at);
    const empty = windows.length ? null : usage.windows.length ? 'The last reading is from before a reset. Waiting for a new one.' : 'This account reports no usage limits.';
    if (!stale) return finish({ state: 'current', badge: null, status: empty, windows, freshness: `Updated ${checked}` });
    const why = problem ? (problem === 'Usage check paused · agent works' ? 'The usage check is paused by the provider; the account still works.' : 'The latest check did not get through.') : 'Waiting for a newer reading from your Mac.';
    return finish({ state: 'stale', badge: 'Last known', status: [empty, why].filter(Boolean).join(' '), windows, freshness: `Last known reading · checked ${checked}` });
  });
}
