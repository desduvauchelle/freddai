import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@freddai/ui/components/button';
import {
  previewShowAndTellRecording, showAndTellRecordingAvailable, cancelShowAndTellRecording, onShowAndTellRecordingState, pickShowAndTellVideo, startShowAndTellRecording, stopShowAndTellRecording,
} from './native-shell';
import {
  deviceLabel, formatBytes, formatElapsed, phaseLabel, POLL_MS, pollingFinished, progressPercent,
  type ShowAndTellPermission, type ShowAndTellSplit, type ShowAndTellStatus, type ShowAndTellVideo,
} from './showAndTell';
import type { CompanionClient } from './companion';
import { setWalkClient, useWalkSnapshot, walkQueue, type DeliveredWalk, type PendingWalk } from './pendingWalks';

type Named = { id: string; name: string; kind?: string | null };
type Props = { hidden?: boolean; keepRecorder?: (active: boolean) => void; reveal?: () => void; client: CompanionClient; projects: Named[]; defaultProject?: string; desktop?: boolean; onOpenThread: (threadId: string) => void; onBack: () => void };
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

/** Step 1: record Freddai itself or choose a screen recording from Photos. */
function RecordStep({ onVideo, keepRecorder, reveal }: Pick<Props, "keepRecorder" | "reveal"> & { onVideo: (video: ShowAndTellVideo) => void }) {
  const review = useRef(reveal);
  review.current = reveal;
  const [available, setAvailable] = useState<boolean | null>(null);
  const [microphone, setMicrophone] = useState(true);
  const [state, setState] = useState<'idle' | 'recording' | 'processing'>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    showAndTellRecordingAvailable().then(v => { if (live) setAvailable(v); }).catch(e => { if (live) setError(errorText(e)); });
    const off = onShowAndTellRecordingState(s => {
      if (!live) return;
      if (s.state === 'review') {
        review.current?.();
        void stopShowAndTellRecording().then(onVideo).catch(e => {
          console.error('showandtell.finish_failed', e);
          setError(errorText(e));
        });
        return;
      }
      setState(s.state);
      setElapsed(s.elapsedS);
    }, e => { if (live) setError(errorText(e)); });
    return () => { live = false; off(); };
  }, [onVideo]);
  useEffect(() => { if (error) console.error('showandtell.capture_failed', error); }, [error]);
  const run = async (action: () => Promise<ShowAndTellVideo | null | void>) => {
    keepRecorder?.(true);
    setState('processing');
    setError('');
    try {
      const video = await action();
      if (video) { review.current?.(); onVideo(video); }
      else if (video === null) setState('idle');
    }
    catch (e) { review.current?.(); setError(errorText(e)); setState('idle'); }
  };
  const start = () => run(async () => { await startShowAndTellRecording({ microphone }); setState('recording'); setElapsed(0); });
  const stop = () => { setState('processing'); return run(() => stopShowAndTellRecording()); };
  return <div className="show-and-tell-step" aria-label="Record">
    <h2>Record</h2>
    {available === false && state === 'idle' && <p role="alert">Screen recording is unavailable on this device.</p>}
    {(available || state === 'recording') && state !== 'processing' && (state === 'idle' ? <>
      <Button onClick={start}>Record Freddai</Button>
      <label className="show-and-tell-toggle"><input type="checkbox" checked={microphone} onChange={e => setMicrophone(e.target.checked)} /> Record my voice</label>
    </> : state === 'recording' ? <>
      <p role="timer" aria-label="Recording time">Recording {formatElapsed(elapsed)}</p>
      <p className="show-and-tell-hint">Tap Back to show another screen, then tap the red Stop button to review.</p>
      <Button onClick={stop}>Stop recording</Button>
      <Button variant="ghost" onClick={() => run(async () => { await cancelShowAndTellRecording(); setState('idle'); })}>Discard</Button>
    </> : null)}
    {state === 'processing' && <p role="status">{available ? 'Processing recording…' : 'Preparing video…'}</p>}
    {state === 'idle' && <Button variant={available ? 'ghost' : 'default'} onClick={() => run(() => pickShowAndTellVideo())}>Choose a screen recording</Button>}
    <p className="show-and-tell-hint">Recording in Freddai captures only this app, and your taps are shown in the recording. To show a bug in another app, start a screen recording from iOS Control Center, then choose it from Photos here.</p>
    {error && <p className="show-and-tell-error" role="alert">{error}</p>}
  </div>;
}

/** Step 2: where the Mac should open the fix thread. */
function SendStep({ client, video, projects, defaultProject, onSend, onBack }: { client: CompanionClient; video: ShowAndTellVideo; projects: Named[]; defaultProject?: string; onSend: (project: string, permission: ShowAndTellPermission, split: ShowAndTellSplit) => void; onBack: () => void }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const act = async (discard: boolean) => {
    setBusy(true);
    setError('');
    try {
      if (!discard) await previewShowAndTellRecording(video.path);
      else {
        if (!client.showAndTellDelete) throw new Error('Cannot delete this recording on this device.');
        await client.showAndTellDelete(video.path);
        onBack();
      }
    } catch (e) {
      console.error(discard ? 'showandtell.discard_failed' : 'showandtell.preview_failed', e);
      setError(errorText(e));
    } finally { setBusy(false); }
  };
  const [project, setProject] = useState(defaultProject && projects.some(p => p.id === defaultProject) ? defaultProject : projects[0]?.id ?? '');
  const [permission, setPermission] = useState<ShowAndTellPermission>('ask');
  const [split, setSplit] = useState<ShowAndTellSplit>('single');
  return <div className="show-and-tell-step" aria-label="Send">
    <h2>Send</h2>
    <p className="show-and-tell-hint">{video.name} · {formatElapsed(video.durationS)} · {formatBytes(video.bytes)}</p>
    {video.warning && <p role="alert">{video.warning}</p>}
    <Button variant="ghost" disabled={busy} onClick={() => void act(false)}>Preview recording</Button>
    {error && <p role="alert">{error}</p>}
    <label>Project
      <select aria-label="Project" value={project} onChange={e => setProject(e.target.value)}>{projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
    </label>
    <div role="group" aria-label="Permissions" className="show-and-tell-split">
      {([['ask', 'Ask'], ['bypass', 'Bypass']] as const).map(([v, label]) => <button key={v} type="button" aria-pressed={permission === v} data-active={permission === v} onClick={() => setPermission(v)}>{label}</button>)}
    </div>
    <div role="group" aria-label="Threads" className="show-and-tell-split">
      {([['single', 'One thread'], ['per_item', 'One per issue']] as const).map(([v, label]) => <button key={v} type="button" aria-pressed={split === v} data-active={split === v} onClick={() => setSplit(v)}>{label}</button>)}
    </div>
    <Button disabled={busy || !project} onClick={() => onSend(project, permission, split)}>Send to Mac</Button>
    <Button variant="ghost" disabled={busy} onClick={() => void act(true)}>Discard recording</Button>
  </div>;
}

/** The walk's own state: uploading with progress, saved and waiting for the Mac, or refused by the Mac. */
function WalkCard({ walk }: { walk: PendingWalk }) {
  const queue = walkQueue();
  const [confirming, setConfirming] = useState(false);
  const percent = progressPercent(walk.sent, walk.video.bytes);
  const discard = confirming
    ? <><p role="alert">Discard this recording? The recording will be deleted from this phone and never sent.</p><Button onClick={() => { void queue.discard(walk.id); }}>Yes, discard</Button><Button variant="ghost" onClick={() => setConfirming(false)}>Keep it</Button></>
    : <Button variant="ghost" onClick={() => setConfirming(true)}>Discard</Button>;
  return <div className="show-and-tell-step" aria-label="Sending">
    <h2>Sending</h2>
    {walk.state === 'uploading' && <><progress aria-label="Upload progress" max={100} value={percent} /><p role="status">Uploading {percent}% ({formatBytes(walk.sent)} of {formatBytes(walk.video.bytes)})</p></>}
    {walk.state === 'queued' && <>
      <p role="status">Your Mac can't be reached. This recording is saved and will send automatically when it's back.</p>
      {walk.error && <p className="show-and-tell-hint">Last attempt: {walk.error}</p>}
      {!confirming && <Button onClick={() => queue.retry(walk.id)}>Try now</Button>}{discard}
    </>}
    {walk.state === 'failed' && <>
      <p className="show-and-tell-error" role="alert">{walk.error}</p>
      {!confirming && <Button onClick={() => queue.retry(walk.id)}>Retry</Button>}{discard}
    </>}
  </div>;
}

/** After the Mac has the video: its analysis phases. */
function DeliveredStep({ client, delivered, onOpenThread }: { client: CompanionClient; delivered: DeliveredWalk; onOpenThread: (id: string) => void }) {
  const walkId = delivered.walkId;
  const [status, setStatus] = useState<ShowAndTellStatus | null>(null);
  const [pollError, setPollError] = useState('');
  const sentAt = useRef(delivered.deliveredAt);
  const poll = useCallback(async (live: () => boolean) => {
    if (!client.showAndTellStatus || !walkId) return true;
    try {
      const next = await client.showAndTellStatus(walkId);
      if (!live()) return true;
      if (next.phase === 'error' || next.phase === 'missing') client.log?.('showandtell.processing_failed', { walkId, ...next });
      setStatus(next); setPollError('');
      return pollingFinished(next, Date.now() - sentAt.current);
    } catch (e) { if (live()) { client.log?.('showandtell.status_failed', { walkId, error: errorText(e) }); setPollError(errorText(e)); } return false; }
  }, [client, walkId]);
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout>;
    const tick = async () => { if (!(await poll(() => live)) && live) timer = setTimeout(tick, POLL_MS); };
    void tick();
    return () => { live = false; clearTimeout(timer); };
  }, [poll]);
  const session = status?.sessions?.[0];
  const back = () => walkQueue().dismissDelivered(delivered.id);
  return <div className="show-and-tell-step" aria-label="Sending">
    <h2>Sending</h2>
    <p role="status">{status ? phaseLabel(status) : 'Checking with your Mac…'}</p>
    {pollError && <p className="show-and-tell-error" role="alert">{pollError}</p>}
    {status?.phase === 'done' && session && <Button onClick={() => onOpenThread(session)}>Open thread</Button>}
    {(status?.phase === 'error' || status?.phase === 'done') && <Button variant="ghost" onClick={back}>Record another show and tell</Button>}
  </div>;
}

export function ShowAndTellScreen({ hidden, keepRecorder, reveal, client, projects, defaultProject, desktop, onOpenThread, onBack }: Props) {
  const [video, setVideo] = useState<ShowAndTellVideo | null>(null);
  const { walks, delivered } = useWalkSnapshot();
  const choices = projects.filter(p => p.kind !== 'commander');
  const walk = walks[0];
  const done = delivered[0];
  const send = (project: string, permission: ShowAndTellPermission, split: ShowAndTellSplit) => {
    if (!video) return;
    setWalkClient(client);
    walkQueue().enqueue(video, deviceLabel(), { project, permission_mode: permission, split });
    keepRecorder?.(false);
    setVideo(null);
  };
  return <section style={hidden ? { display: 'none' } : undefined} className="companion-schedules-screen companion-show-and-tell" data-desktop={desktop || undefined} aria-label="Show and tell">
    <header className="companion-schedules-header">
      <Button variant="ghost" size="icon" aria-label="Back" onClick={onBack}><ArrowLeft /></Button>
      <h1>Show and tell</h1>
    </header>
    <div className="companion-schedules-body">
      {walk ? <WalkCard walk={walk} />
        : done ? <DeliveredStep key={done.id} client={client} delivered={done} onOpenThread={onOpenThread} />
        : !video ? <RecordStep keepRecorder={keepRecorder} reveal={reveal} onVideo={setVideo} />
        : <SendStep client={client} video={video} projects={choices} defaultProject={defaultProject} onBack={() => { keepRecorder?.(false); setVideo(null); }} onSend={send} />}
      {walks.length > 1 && <p className="show-and-tell-hint">{walks.length - 1} more {walks.length === 2 ? 'recording is' : 'recordings are'} waiting to send.</p>}
    </div>
  </section>;
}
