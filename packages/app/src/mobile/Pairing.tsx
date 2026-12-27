import { useEffect, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { clearLocalCompanionData } from './local-data';
import { currentViewScope, OUTBOX_SCOPE_KEY } from './companion-cache';
import { Button } from '@freddai/ui/components/button';
import { Input } from '@freddai/ui/components/input';
/** A new pairing gets a new scope; everything the old one held (view caches, drafts, outbox, old snapshot cache) is cleared, and only the new scope's caches may exist afterwards. */
function rotateScope() {
  const old = localStorage.getItem(OUTBOX_SCOPE_KEY);
  localStorage.setItem(OUTBOX_SCOPE_KEY, crypto.randomUUID());
  void clearLocalCompanionData({ scope: old, keepViewScope: currentViewScope() }).catch(e => console.error('[pairing] clearing the old pairing data failed', e));
}
export function Pairing({ children, footer, deviceKind = "Phone" }: { footer?: ReactNode; deviceKind?: "Phone" | "Desktop"; children: (pairAgain: () => void) => ReactNode }) {
  const [paired, setPaired] = useState<boolean>(), [code, setCode] = useState(''), [name, setName] = useState(deviceKind === 'Desktop' ? (/Windows/i.test(navigator.userAgent) ? 'My Windows PC' : /Mac/i.test(navigator.userAgent) ? 'My satellite Mac' : 'My computer') : /Android/i.test(navigator.userAgent) ? 'My Android' : 'My iPhone');
  const [setup, setSetup] = useState(''), [waiting, setWaiting] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    if (deviceKind !== 'Desktop') return;
    const reconnect = () => { setPaired(false); setWaiting(false); setCode(''); setSetup(''); setError(''); };
    window.addEventListener('freddai:satellite-pair', reconnect);
    return () => window.removeEventListener('freddai:satellite-pair', reconnect);
  }, [deviceKind]);
  useEffect(() => { void invoke<boolean>('companion_pairing_status').then(setPaired).catch(e => setError(String(e))); }, []);
  useEffect(() => {
    if (!waiting) return;
    let active = true; let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try { const ready = await invoke<boolean>('companion_pair_claim'); if (!active) return; if (ready) { rotateScope(); setWaiting(false); setPaired(true); return; } }
      catch (e) { if (active) { setWaiting(false); setError(String(e)); } return; }
      if (active) timer = setTimeout(poll, 1500);
    }
    void poll(); return () => { active = false; clearTimeout(timer); };
  }, [waiting]);
  if (paired) return <>{children(() => { setPaired(false); setCode(''); setError(''); })}</>;
  return <main className="companion companion-pairing">
    <h1>Connect to your Mac</h1><p>On your original Mac, open Freddai → Settings → Devices & satellite → Pair device. Enter the name of this device, the pairing code, and the Mac setup below. Click Connect, then approve on the original Mac.</p>
    <p>For this first connection, keep both devices on the same local network.</p>
    <form onSubmit={async e => { e.preventDefault(); setBusy(true); setError(''); try { await invoke('companion_pair', { code, name, setup: setup || null }); setWaiting(true); } catch (e) { setError(String(e)); } finally { setBusy(false); } }}>

      <label htmlFor="pair-device-name">{deviceKind === 'Desktop' ? 'Satellite app name' : 'Device name'}</label><Input id="pair-device-name" maxLength={80} value={name} onChange={e => setName(e.target.value)} disabled={busy || waiting} />
      <label htmlFor="pair-device-code">Pairing code</label><Input id="pair-device-code" inputMode="numeric" pattern="[0-9]{6}" autoComplete="one-time-code" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} disabled={busy || waiting} />
      <label htmlFor="pair-mac-setup">Mac setup</label><textarea id="pair-mac-setup" aria-describedby="pair-mac-help" rows={3} value={setup} onChange={e => setSetup(e.target.value)} disabled={busy || waiting} placeholder="Paste Mac setup" autoCapitalize="off" autoCorrect="off" spellCheck={false} /><p id="pair-mac-help">First connection only: this tells Freddai where your original Mac is and verifies its identity securely. Copy it from that Mac’s Devices & satellite settings. Leave blank when reconnecting to the same Mac.</p>
      <Button type="submit" disabled={paired === undefined || code.length !== 6 || !name.trim() || busy || waiting}>{busy ? 'Connecting…' : 'Connect'}</Button>
    </form>
    {waiting && <p role="status">Waiting for approval on your Mac…</p>}
    {error && <p role="alert">{error}</p>}
    <Button variant="ghost" onClick={() => { setWaiting(false); setCode(''); setError(''); void invoke<boolean>('companion_pairing_status').then(setPaired).catch(e => setError(String(e))); }}>Back</Button>
    {footer}
  </main>;
}
