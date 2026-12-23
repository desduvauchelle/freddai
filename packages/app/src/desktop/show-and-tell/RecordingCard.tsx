import { useEffect, useState } from "react";
import { CircleAlert, Square, X } from "lucide-react";
import { showAndTell, elapsedSeconds, formatClock, targetLabel, useShowAndTell, type ShowAndTell, type ShowAndTellStore } from "./showAndTell";
import "./show-and-tell.css";

const selectingHint = (walk: ShowAndTell) => walk.mode === "app" ? "Click a window to record… (Esc to cancel)" : walk.mode === "screen" ? "Click a screen to record… (Esc to cancel)" : "Drag a region on screen… (Esc to cancel)";

/** Compact recording indicator for the app header: dot, clock, mic meter, Stop and Cancel. The target label lives in the tooltip; errors stay visible on the pill. */
export function RecordingCard({ walk, store = showAndTell }: { walk: ShowAndTell; store?: ShowAndTellStore }) {
  const [now, setNow] = useState(Date.now());
  const [confirming, setConfirming] = useState(false);
  const recording = walk.phase === "recording";
  useEffect(() => {
    if (!recording) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [recording]);
  if (!recording) {
    return <div className="show-and-tell-header-pill" data-state="selecting" role="status" aria-label="Show and tell region selection" title={selectingHint(walk)}>
      <span className="show-and-tell-header-hint">{selectingHint(walk)}</span>
    </div>;
  }
  const level = Math.min(1, Math.max(0, walk.level));
  const target = walk.region ? targetLabel(walk.region) : "";
  return <div className="show-and-tell-header-pill" data-state={walk.error ? "error" : "recording"} role="status" aria-label="Show and tell recording" title={walk.error ?? (target ? `Recording show and tell — ${target}` : "Recording show and tell")}>
    <span className="show-and-tell-dot" aria-hidden="true" />
    <time className="show-and-tell-clock">{formatClock(elapsedSeconds(walk, now))}</time>
    {walk.error && <span className="show-and-tell-header-error" role="alert"><CircleAlert size={13} aria-hidden="true" /><span>{walk.error}</span></span>}
    <span className="show-and-tell-meter" role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={1} aria-valuenow={level}><span style={{ transform: `scaleX(${level})` }} /></span>
    <button type="button" className="show-and-tell-stop" disabled={walk.stopping} aria-busy={walk.stopping} onClick={() => void store.stop()}><Square size={10} aria-hidden="true" />{walk.stopping ? "Stopping…" : "Stop"}</button>
    {confirming
      ? <span className="show-and-tell-header-confirm" role="group" aria-label="Discard recording"><span>Discard recording?</span>
        <button type="button" className="show-and-tell-header-link" onClick={() => setConfirming(false)}>No</button>
        <button type="button" className="show-and-tell-header-link" data-danger="true" onClick={() => void store.cancel()}>Yes</button></span>
      : <button type="button" className="show-and-tell-close" aria-label="Cancel recording" title="Cancel recording" disabled={walk.stopping} onClick={() => setConfirming(true)}><X size={13} aria-hidden="true" /></button>}
  </div>;
}

/** Mounted in the app header: shows the recording pill while a show and tell is selecting or recording. Hidden when show and tell is not enabled. */
export function TitlebarRecording({ enabled, store = showAndTell }: { enabled: boolean; store?: ShowAndTellStore }) {
  const { walk } = useShowAndTell(store);
  if (!enabled || !walk || (walk.phase !== "recording" && walk.phase !== "selecting")) return null;
  return <RecordingCard walk={walk} store={store} />;
}
