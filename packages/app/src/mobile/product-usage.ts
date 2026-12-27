import { usageSummary, type UsageLine } from '../desktop/usage';
import { accountUsageView, currentWindows, type UsageColumns } from '../desktop/useAccountUsage';
import type { CompanionProductUsage } from './companion';

export type ProductUsageCard = {
  /** Worded columns for the agent picker's rows. */
  columns: UsageColumns;
  summary: string; color: string;
  id: string; name: string; product: string; remaining: number | null;
  capacity: string; reset: string; stale: boolean; details: string;
  /** e.g. "61% left · 3 hours"; null when the account has no session window. */
  session: string | null; sessionRemaining: number | null;
  /** e.g. "88% left · 2 days"; null when the account has no weekly window. */
  weekly: string | null; weeklyRemaining: number | null;
  /** Short reason when there is no usable usage reading (e.g. "Sign-in expired · reconnect"); null when usage is present. */
  status: string | null;
  /** Session or weekly (All models) window is at 0% left. */
  exhausted: boolean;
};

const lineText = (line: UsageLine | null) => line && line.remaining !== null ? `${Math.round(line.remaining)}% left · ${line.relativeReset}` : null;

export function productUsageCards(products: CompanionProductUsage[] = [], now = Date.now()): ProductUsageCard[] {
  return products.map(account => {
    const product = account.provider === 'codex' ? 'Codex' : account.provider === 'claude' ? 'Claude' : account.provider === 'openrouter' ? 'OpenRouter' : account.provider;
    const view = accountUsageView(account, { usage: account.usage ?? undefined, error: account.error ?? undefined }, now);
    if (account.provider === 'ollama') {
      return { id: account.id, name: account.name, product: 'Ollama', color: account.color,
        columns: view.columns, summary: view.text, capacity: view.text, details: view.detail, remaining: view.remaining,
        reset: '', stale: false, status: null, exhausted: false,
        session: null, sessionRemaining: null, weekly: null, weeklyRemaining: null };
    }
    const { remaining } = view;
    const stale = !!account.usage && (!!account.error || now - account.usage.checked_at > 300000);
    const summary = usageSummary(currentWindows(account.usage?.windows || [], stale, now), now);
    const status = remaining === null ? view.text : null;
    const capacity = status ?? `${Math.round(remaining as number)}% left`;
    const lines = summary.lines.map(l => `${l.label} · ${l.remaining === null ? 'unavailable' : `${Math.round(l.remaining)}% left`} · ${l.resetText}`).join('\n')
      || (account.error ? view.text : 'Usage could not be retrieved from this product. Check the connection on your Mac.');
    return { columns: view.columns, summary: view.text, color: account.color, id: account.id, name: account.name, product, remaining, capacity,
      reset: remaining === null ? 'Check on your Mac' : view.relativeReset, stale,
      session: lineText(summary.session), sessionRemaining: summary.session?.remaining ?? null,
      weekly: lineText(summary.weekly), weeklyRemaining: summary.weekly?.remaining ?? null,
      status, exhausted: view.exhausted,
      details: `${product} · ${account.name}\n\n${lines}${account.error ? `\n\n${account.error}` : ''}${stale ? '\n\nLast known reading. Waiting for an update from your Mac.' : ''}` };
  });
}
