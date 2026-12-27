import { useEffect, useState } from 'react';
import type { CompanionProductUsage } from './companion';
import { settingsUsageAccounts } from './settings-usage';

/** The Usage group of the companion Settings sheet. Pure display of the Mac's snapshot: it never fetches, so it cannot hold up chat. */
export function SettingsUsage({ products, accounts, connected, loaded = true }: { products?: CompanionProductUsage[]; accounts?: { id: string; name: string; provider: string; disabled?: boolean }[]; connected: boolean; /** False until the first snapshot from the Mac arrived. */ loaded?: boolean }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  const rows = settingsUsageAccounts(products, accounts, now);
  const count = rows.length === 1 ? '1 assistant account' : `${rows.length} assistant accounts`;
  return <details className="companion-settings-group settings-usage-group" open>
    <summary>Usage<span>{rows.length ? `${count} on your Mac` : 'Assistant accounts on your Mac'}</span></summary>
    <div>
      {!connected && <p className="settings-usage-note" role="status">Your Mac is not connected. These are the last readings it sent.</p>}
      {!rows.length && <p className="settings-usage-note">{loaded ? 'No assistant accounts are set up on your Mac yet.' : 'Waiting for your Mac to send its accounts.'}</p>}
      {!!rows.length && <ul className="settings-usage" aria-label="Usage by assistant account">{rows.map(row => <li key={row.id} className="settings-usage-account" data-state={row.state} data-testid={`settings-usage-${row.id}`} aria-label={row.spoken}>
        <div className="settings-usage-head">
          <i style={row.color ? { background: row.color } : undefined} />
          <strong>{row.name}</strong>
          <span>{row.product}</span>
          {row.disabled && <em data-tone="muted">Turned off</em>}
          {row.badge && <em data-tone={row.state}>{row.badge}</em>}
        </div>
        {row.windows.map(w => <div className="settings-usage-window" key={w.key}>
          <span className="settings-usage-label">{w.label}</span>
          <span className="settings-usage-percent" data-unknown={w.remaining === null || undefined}>{w.percent}</span>
          {w.remaining !== null && <span className="settings-usage-bar"><b style={{ width: `${Math.round(w.remaining)}%` }} data-low={w.remaining <= 10 || undefined} /></span>}
          <span className="settings-usage-reset">{w.reset}</span>
        </div>)}
        {row.status && <p className="settings-usage-status">{row.status}</p>}
        {row.freshness && <p className="settings-usage-fresh">{row.freshness}</p>}
      </li>)}</ul>}
    </div>
  </details>;
}
