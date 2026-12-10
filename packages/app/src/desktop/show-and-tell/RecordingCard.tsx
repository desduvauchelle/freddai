import { useEffect, useState } from "react";
import { Square } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { showAndTell, elapsedSeconds, formatClock, targetLabel, type ShowAndTell, type ShowAndTellStore } from "./showAndTell";
import "./show-and-tell.css";

/** Always-visible recording controls in the main window's dock, independent of the floating pill window. */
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
    return <section className="show-and-tell-card" data-state="selecting" role="status" aria-label="Show and tell region selection">
      <header><strong>{walk.mode === "app" ? "Click a window to record… (Esc to cancel)" : "Drag a region on screen… (Esc to cancel)"}</strong></header>
    </section>;
  }
  const level = Math.min(1, Math.max(0, walk.level));
  return <section className="show-and-tell-card" data-state="recording" role="status" aria-label="Show and tell recording">
    <header><span className="show-and-tell-dot" aria-hidden="true" /><strong>Recording show and tell</strong></header>
    {walk.region && <p className="show-and-tell-target" title={targetLabel(walk.region)}>{targetLabel(walk.region)}</p>}
    {walk.error && <p className="show-and-tell-error" role="alert">{walk.error}</p>}
    <div className="show-and-tell-rec-row">
      <time className="show-and-tell-clock">{formatClock(elapsedSeconds(walk, now))}</time>
      <span className="show-and-tell-meter" role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={1} aria-valuenow={level}><span style={{ transform: `scaleX(${level})` }} /></span>
      <button type="button" className="show-and-tell-stop show-and-tell-stop-lg" disabled={walk.stopping} aria-busy={walk.stopping} onClick={() => void store.stop()}><Square size={12} aria-hidden="true" />{walk.stopping ? "Stopping…" : "Stop"}</button>
    </div>
    {confirming
      ? <div className="show-and-tell-confirm" role="group" aria-label="Discard recording"><span>Discard recording?</span>
        <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(false)}>No</Button>
        <Button type="button" size="sm" onClick={() => void store.cancel()}>Yes</Button></div>
      : <div className="show-and-tell-actions"><Button type="button" variant="ghost" size="sm" disabled={walk.stopping} onClick={() => setConfirming(true)}>Cancel</Button></div>}
  </section>;
}
