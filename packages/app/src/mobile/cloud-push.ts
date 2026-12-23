// CloudKit notification path (docs/cloudkit-push.md): the phone keeps a random pair id, subscribes to that pair in its own
// iCloud private database, and tells the Mac the id (composer op `cloud_push`) so the Mac writes notices for it.
import { reconcileCloudPush, type CloudPushResult, type CloudPushState } from './native-shell';
import { navDiagnostics } from './nav-diagnostics';

export const CLOUD_PAIR_KEY = 'freddai.cloudpush.pair';
const CLOUD_SENT_KEY = 'freddai.cloudpush.sent';
const RESEND_MS = 24 * 3_600_000;
type Sent = { pair: string | null; state: string; at: number };
export type CloudPushDeps = {
  send: (input: { pair: string | null; state: CloudPushState; detail?: string }) => Promise<unknown>;
  /** Shows a short message in the companion's push error surface. */
  report: (message: string, cause?: unknown) => void;
  /** The system notification permission was already refused and reported by the APNs registration. */
  permissionAlreadyReported?: boolean;
};

const errorText = (e: unknown) => e instanceof Error ? e.message : typeof e === 'string' ? e : JSON.stringify(e);
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
export function cloudPushPair(storage: Storage = localStorage): string {
  try {
    const existing = storage.getItem(CLOUD_PAIR_KEY);
    if (existing && /^[0-9a-f]{32}$/.test(existing)) return existing;
  } catch { /* Storage unavailable: a fresh id each launch. */ }
  const pair = hex(crypto.getRandomValues(new Uint8Array(16)));
  try { storage.setItem(CLOUD_PAIR_KEY, pair); } catch (e) { console.warn('[cloudpush]', 'could not remember the pair id', e); }
  return pair;
}
function lastSent(): Sent | null {
  try {
    const v = JSON.parse(localStorage.getItem(CLOUD_SENT_KEY) || 'null') as Partial<Sent> | null;
    return v && (v.pair === null || typeof v.pair === 'string') && typeof v.state === 'string' && typeof v.at === 'number' ? v as Sent : null;
  } catch { return null; }
}
/** Runs reconcile calls one at a time so a re-pair's `[]` can never land after the next pairing's subscribe. */
let queue: Promise<unknown> = Promise.resolve();
const serial = <T,>(task: () => Promise<T>): Promise<T> => { const run = queue.then(task, task); queue = run.catch(() => {}); return run; };

const MESSAGES: Partial<Record<CloudPushState, string>> = {
  iCloudUnavailable: 'iCloud is off on this iPhone — sign in to iCloud to get Mac notifications',
  permissionDenied: 'Notifications are off for Freddai',
};
/** Subscribes this phone's pair id in iCloud, then tells the Mac (only when pair/state changed or daily). */
export function startCloudPush(deps: CloudPushDeps): Promise<void> {
  return serial(async () => {
    const pair = cloudPushPair();
    let result: CloudPushResult;
    try { result = await reconcileCloudPush([pair]); }
    catch (e) { result = { state: 'failed', detail: errorText(e) }; }
    const code = result.detail?.match(/^\[(account|list|zone|subscribe|remove):[\w.]+:-?\d+:-?\d+\]/)?.[0];
    // CKError 10/2007 has multiple causes. Only forward known categories, never the server payload.
    const reason = /invalid bundle id for container/i.test(result.detail ?? '') ? 'bundleContainerMismatch'
      : /not permitted/i.test(result.detail ?? '') ? 'operationNotPermitted'
      : /not entitled/i.test(result.detail ?? '') ? 'missingEntitlement' : undefined;
    const metrics = { state: result.state, code, reason, subscribed: result.subscribed, created: result.created, deleted: result.deleted, probe: result.probe };
    console.info('cloudpush.state', metrics);
    navDiagnostics.nav('cloudpush.state', metrics);
    if (result.state === 'failed') deps.report(`Mac notifications via iCloud failed: ${result.detail ?? 'unknown error'}`);
    else if (result.state === 'permissionDenied') { if (!deps.permissionAlreadyReported) deps.report(MESSAGES.permissionDenied!); }
    else if (result.state !== 'active' && result.state !== 'cloudKitNotEnabled') deps.report(MESSAGES[result.state] ?? `Mac notifications via iCloud: ${result.state}`);

    const sentPair = result.state === 'active' ? pair : null;
    const last = lastSent();
    if (last && last.pair === sentPair && last.state === result.state && Date.now() - last.at < RESEND_MS) return;
    try {
      // Keep raw CloudKit errors on the phone. The Mac only stores state and
      // rejects diagnostics longer than 200 Unicode scalars.
      const detail = result.state !== 'failed' && result.detail && Array.from(result.detail).length <= 200
        ? result.detail : undefined;
      await deps.send({ pair: sentPair, state: result.state, ...(detail ? { detail } : {}) });
      try { localStorage.setItem(CLOUD_SENT_KEY, JSON.stringify({ pair: sentPair, state: result.state, at: Date.now() })); }
      catch (e) { console.warn('[cloudpush]', 'could not remember the sent state; it will be re-sent next launch', e); }
    } catch (e) {
      deps.report(`Mac notifications via iCloud: couldn't tell your Mac: ${errorText(e)}`, e);
    }
  });
}
/** The pairing was forgotten or replaced: remove every subscription and the pair id (a new pairing gets a new one). */
export function forgetCloudPush(): Promise<void> {
  let hadPair = false;
  try { hadPair = !!localStorage.getItem(CLOUD_PAIR_KEY); localStorage.removeItem(CLOUD_PAIR_KEY); localStorage.removeItem(CLOUD_SENT_KEY); } catch { /* Nothing stored. */ }
  if (!hadPair) return Promise.resolve(); // this install never subscribed anything
  return serial(async () => {
    try { await reconcileCloudPush([]); }
    catch (e) { console.warn('[cloudpush]', 'could not remove the iCloud subscriptions', e); }
  });
}
