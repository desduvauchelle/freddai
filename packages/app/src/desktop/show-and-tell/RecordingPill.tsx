import { useEffect, useRef, useState } from "react";
import { Square } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { showAndTell, elapsedSeconds, formatClock, useShowAndTell, type ShowAndTellStore } from "./showAndTell";
import "./show-and-tell.css";

/** Content of the `show-and-tell-pill` window: red dot, clock, mic level and Stop. Seeded from the window URL because it opens after recording began. */
export function RecordingPill({ store = showAndTell, search = window.location.search, onClose = () => { void getCurrentWindow().close(); } }: { store?: ShowAndTellStore; search?: string; onClose?: () => void }) {
  const { walk } = useShowAndTell(store);
  const [now, setNow] = useState(Date.now());
  const seeded = useRef(false);
  if (!seeded.current) {
    seeded.current = true;
    const q = new URLSearchParams(search), id = q.get("id");
    if (id && !store.getSnapshot().walk) store.seed({ id, startedAt: Number(q.get("started")) || Date.now() });
  }
  useEffect(() => {
    let off = () => {};
    let gone = false;
    void store.attach({ hotkey: false }).then(unlisten => { if (gone) unlisten(); else off = unlisten; });
    return () => { gone = true; off(); };
  }, [store]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 250); return () => clearInterval(t); }, []);
  const recording = walk?.phase === "recording";
  useEffect(() => { if (seeded.current && !recording) onClose(); }, [recording]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); void store.stop(); } };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [store]);
  if (!walk) return null;
  const level = Math.min(1, Math.max(0, walk.level));
  return <div className="show-and-tell-pill" role="status" aria-label="Show and tell recording">
    <span className="show-and-tell-dot" aria-hidden="true" />
    <time className="show-and-tell-clock">{formatClock(elapsedSeconds(walk, now))}</time>
    <span className="show-and-tell-meter" role="meter" aria-label="Microphone level" aria-valuemin={0} aria-valuemax={1} aria-valuenow={level}><span style={{ transform: `scaleX(${level})` }} /></span>
    <button type="button" className="show-and-tell-stop" onClick={() => void store.stop()} title="Stop (Esc)"><Square size={11} aria-hidden="true" />Stop</button>
  </div>;
}
