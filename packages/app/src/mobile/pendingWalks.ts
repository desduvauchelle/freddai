import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { ShowAndTellSendOpts, ShowAndTellVideo } from './showAndTell';
import type { CompanionClient } from './companion';
import { retryableDelivery, retryDelayMs, scopedKey } from './outbox';

/**
 * Show and tells that have not reached the Mac yet. Same idea as the message outbox: persisted in localStorage, retried with the outbox backoff
 * (2, 4, 8, 16, then every 30 s) and on online / foreground / host reconnect, and resumed from the byte count the Mac reports.
 * The video file is deleted only after the Mac acknowledged `finish`, or when the user discards the walk.
 */
export const WALKS_KEY = 'freddai.companion.showandtells.v1';
/** Key used before the feature was renamed from "Bug walk"; read as a fallback when the new key has never been written. */
export const LEGACY_WALKS_KEY = 'freddai.companion.bugwalks.v1';
/** uploading: a send is running. queued: transport failure, retried automatically. failed: the Mac refused it; only the user can retry or discard. */
export type WalkState = 'uploading' | 'queued' | 'failed';
export type PendingWalk = { id: string; video: ShowAndTellVideo; device: string; opts: ShowAndTellSendOpts; uploadId?: string; createdAt: number; attempts: number; state: WalkState; sent: number; error?: string; retryAt?: number };
/** A walk the Mac acknowledged. Kept in memory only, so the open screen can keep polling its phases. */
export type DeliveredWalk = { id: string; walkId: string; deliveredAt: number; video: ShowAndTellVideo; opts: ShowAndTellSendOpts };
export type WalkSnapshot = { walks: PendingWalk[]; delivered: DeliveredWalk[] };
export type WalkLog = (event: string, fields: Record<string, unknown>) => void;
type WalkClient = Pick<CompanionClient, 'showAndTellSend' | 'showAndTellUploadStatus' | 'showAndTellDelete' | 'showAndTellCleanup'>;
export type WalkQueueDeps = {
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  key: () => string;
  /** Pre-rename key to read when `key()` has no value yet. */
  legacyKey?: () => string;
  client: () => WalkClient | undefined;
  log: WalkLog;
  now?: () => number;
};

const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
/** The Mac dropped the upload id (pruned after 24 h, restarted, or a chunk no longer fits): the upload has to start over. */
const lostUpload = (error: string) => /Upload expired|Chunk out of order|Upload incomplete|Invalid upload/i.test(error);
/** Videos that must survive the 24 h sweep. */
export const keepList = (walks: Pick<PendingWalk, 'video'>[]) => walks.map(w => w.video.path);

export function readWalks(storage: Pick<Storage, 'getItem'>, key: string): PendingWalk[] {
  try {
    const items: PendingWalk[] = JSON.parse(storage.getItem(key) || '[]');
    // A send the app was killed in the middle of is a queued walk; the Mac tells us how far it got.
    return items.filter(w => w?.id && w.video?.path).map(w => ({ ...w, state: w.state === 'uploading' ? 'queued' : w.state, retryAt: undefined }));
  } catch { return []; }
}

export function createWalkQueue(deps: WalkQueueDeps) {
  const now = deps.now ?? Date.now;
  const legacyKey = deps.legacyKey?.();
  const migrate = !!legacyKey && deps.storage.getItem(deps.key()) === null && deps.storage.getItem(legacyKey) !== null;
  let walks = readWalks(deps.storage, migrate ? legacyKey! : deps.key());
  let delivered: DeliveredWalk[] = [];
  let snapshot: WalkSnapshot = { walks, delivered };
  let connected = true;
  let busy: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const log: WalkLog = (event, fields) => { try { deps.log(event, fields); } catch (e) { console.error('[showandtell-log]', event, e); } };

  const persist = () => {
    try { deps.storage.setItem(deps.key(), JSON.stringify(walks)); }
    catch (e) { log('showandtell.persist_failed', { error: errorText(e), walks: walks.length }); }
  };
  if (migrate) { log('showandtell.queue_migrated', { from: legacyKey, to: deps.key(), walks: walks.length }); persist(); }
  const publish = () => { snapshot = { walks, delivered }; for (const l of listeners) l(); };
  const patch = (id: string, change: Partial<PendingWalk>, save = true) => {
    walks = walks.map(w => w.id === id ? { ...w, ...change } : w);
    if (save) persist();
    publish();
  };
  const remove = (id: string) => { walks = walks.filter(w => w.id !== id); persist(); publish(); };
  const deleteFile = async (walk: PendingWalk, why: string) => {
    try { await deps.client()?.showAndTellDelete?.(walk.video.path); }
    catch (e) { log('showandtell.file_delete_failed', { id: walk.id, why, error: errorText(e) }); }
  };

  const schedule = () => {
    clearTimeout(timer);
    const due = walks.filter(w => w.state === 'queued').map(w => w.retryAt ?? 0);
    if (!due.length) return;
    timer = setTimeout(() => { void tick(); }, Math.max(0, Math.min(...due) - now()));
  };
  const queueIt = (walk: PendingWalk, error: string, reason: string) => {
    const retryAt = now() + retryDelayMs(walk.attempts);
    patch(walk.id, { state: 'queued', error, retryAt });
    log('showandtell.queued', { id: walk.id, reason, error, attempts: walk.attempts, retryInMs: retryAt - now() });
    schedule();
  };

  /** One send attempt: ask the Mac how much it holds, resume from there, or start over if it has forgotten the upload. */
  async function attempt(id: string, trigger: string) {
    const first = walks.find(w => w.id === id);
    if (!first || busy) return;
    busy = id;
    let walk: PendingWalk = { ...first, attempts: first.attempts + 1 };
    patch(id, { state: 'uploading', error: undefined, retryAt: undefined, attempts: walk.attempts });
    try {
      const client = deps.client();
      if (!connected || !client?.showAndTellSend) { queueIt(walk, 'Your Mac is not connected.', connected ? 'no_client' : 'offline'); return; }
      let uploadId = walk.uploadId;
      for (let pass = 0; pass < 2; pass++) {
        let offset = 0;
        const restart = (reason: string) => { uploadId = undefined; offset = 0; patch(id, { uploadId: undefined, sent: 0 }); log('showandtell.restarted', { id, reason }); };
        try {
          if (uploadId) {
            const held = await client.showAndTellUploadStatus?.(uploadId);
            if (!held) restart('this connection cannot ask the Mac how much it holds');
            else if (!held.known) restart('the Mac no longer knows this upload (pruned after 24 hours, or the Mac restarted)');
            else if (held.received > walk.video.bytes) restart('the Mac holds more bytes than the video file');
            else { offset = held.finished ? walk.video.bytes : held.received; log('showandtell.resumed', { id, uploadId, offset, total: walk.video.bytes }); }
          }
          if (walk.attempts > 1) log('showandtell.retry_attempt', { id, attempt: walk.attempts, trigger, uploadId: uploadId ?? null, resumeOffset: offset });
          const progress = (sent: number, total: number, started?: string) => {
            if (started && started !== uploadId) { uploadId = started; patch(id, { uploadId: started, sent }, true); }
            else patch(id, { sent: total > 0 ? Math.min(walk.video.bytes, sent) : 0 }, false);
          };
          const result = uploadId ? await client.showAndTellSend(walk.video, walk.device, walk.opts, progress, { uploadId, offset }) : await client.showAndTellSend(walk.video, walk.device, walk.opts, progress);
          walks = walks.filter(w => w.id !== id); persist();
          delivered = [...delivered, { id, walkId: result.id, deliveredAt: now(), video: walk.video, opts: walk.opts }];
          publish();
          log('showandtell.delivered', { id, walk: result.id, attempts: walk.attempts, bytes: walk.video.bytes });
          await deleteFile(walk, 'delivered');
          return;
        } catch (e) {
          const error = errorText(e);
          if (pass === 0 && uploadId && lostUpload(error)) { restart(`the Mac rejected the resumed upload: ${error}`); continue; }
          walk = walks.find(w => w.id === id) ?? walk;
          if (retryableDelivery(error)) queueIt(walk, error, 'transport');
          else { patch(id, { state: 'failed', error, retryAt: undefined }); log('showandtell.failed', { id, error, attempts: walk.attempts }); }
          return;
        }
      }
    } finally { busy = null; schedule(); void tick(); }
  }

  /** Starts the oldest walk that is due. At most one upload runs at a time. */
  async function tick(trigger = 'timer') {
    if (busy || !connected) return;
    const next = walks.find(w => w.state === 'queued' && (w.retryAt ?? 0) <= now());
    if (next) await attempt(next.id, trigger);
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setConnected(value: boolean) { connected = value; },
    /** A new walk the user just sent. It is persisted before the first byte moves. */
    enqueue(video: ShowAndTellVideo, device: string, opts: ShowAndTellSendOpts) {
      const walk: PendingWalk = { id: `walk-${now()}-${Math.random().toString(36).slice(2, 8)}`, video, device, opts, createdAt: now(), attempts: 0, state: 'queued', sent: 0 };
      walks = [...walks, walk]; persist(); publish();
      log('showandtell.enqueued', { id: walk.id, bytes: video.bytes, project: opts.project });
      void attempt(walk.id, 'send');
      return walk.id;
    },
    /** Outbox triggers (online, foreground, host reconnect): skip the backoff and try now. */
    retryNow(reason: string) {
      if (!walks.some(w => w.state === 'queued')) return;
      log('showandtell.retry_trigger', { reason, online: typeof navigator === 'undefined' ? null : navigator.onLine });
      walks = walks.map(w => w.state === 'queued' ? { ...w, retryAt: undefined } : w);
      publish();
      void tick(reason);
    },
    /** The "Try now" / "Retry" buttons. */
    retry(id: string) {
      const walk = walks.find(w => w.id === id);
      if (!walk || walk.state === 'uploading') return;
      log('showandtell.retry_trigger', { reason: 'manual', id });
      void attempt(id, 'manual');
    },
    async discard(id: string) {
      const walk = walks.find(w => w.id === id);
      if (!walk || walk.state === 'uploading') return;
      remove(id); schedule();
      log('showandtell.discarded', { id, uploadId: walk.uploadId ?? null, sent: walk.sent });
      await deleteFile(walk, 'discarded');
    },
    dismissDelivered(id: string) { delivered = delivered.filter(d => d.id !== id); publish(); },
    /** The 24 h sweep, run from JS so videos still waiting are never deleted. */
    async cleanup() {
      try { await deps.client()?.showAndTellCleanup?.(keepList(walks)); }
      catch (e) { log('showandtell.cleanup_failed', { error: errorText(e) }); }
    },
    start() { schedule(); void tick('start'); },
    stop() { clearTimeout(timer); },
  };
}
export type WalkQueue = ReturnType<typeof createWalkQueue>;

let shared: WalkQueue | undefined;
let sharedClient: CompanionClient | undefined;
/** The app-wide queue. Created on first use so storage is read once, after pairing scope is known. */
export function walkQueue(): WalkQueue {
  return shared ??= createWalkQueue({
    storage: localStorage,
    key: () => scopedKey(WALKS_KEY),
    legacyKey: () => scopedKey(LEGACY_WALKS_KEY),
    client: () => sharedClient,
    log: (event, fields) => { console.info('[companion-showandtell]', JSON.stringify({ event, ...fields })); sharedClient?.log?.(event, fields); },
  });
}
/** Lets the Show and tell screen send even when no driver is mounted (tests, previews). */
export function setWalkClient(client: CompanionClient) { sharedClient = client; }
export function resetWalkQueueForTests() { shared?.stop(); shared = undefined; sharedClient = undefined; }
export const useWalkSnapshot = () => { const q = walkQueue(); return useSyncExternalStore(q.subscribe, q.getSnapshot); };

/** App-level driver: mounted once from MobileApp so retries run whether or not the Show and tell screen is open. */
export function useWalkDriver(client: CompanionClient, connected: boolean) {
  sharedClient = client;
  const queue = walkQueue();
  queue.setConnected(connected);
  useEffect(() => { void queue.cleanup(); queue.start(); return () => queue.stop(); }, [queue]);
  const wasConnected = useRef(connected);
  useEffect(() => { if (connected && !wasConnected.current) queue.retryNow('host-reconnected'); wasConnected.current = connected; }, [connected, queue, wasConnected]);
  useEffect(() => {
    const online = () => queue.retryNow('online');
    const foreground = () => { if (document.visibilityState === 'visible') queue.retryNow('foreground'); };
    const focus = () => queue.retryNow('focus');
    window.addEventListener('online', online); window.addEventListener('focus', focus); document.addEventListener('visibilitychange', foreground);
    const network = (navigator as Navigator & { connection?: EventTarget }).connection;
    network?.addEventListener('change', online);
    return () => { window.removeEventListener('online', online); window.removeEventListener('focus', focus); document.removeEventListener('visibilitychange', foreground); network?.removeEventListener('change', online); };
  }, [queue]);
}
