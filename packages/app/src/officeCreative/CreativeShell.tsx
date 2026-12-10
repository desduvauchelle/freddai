import { createPortal } from "react-dom";
import { Eye, EyeOff, Pause, Play, Volume2, VolumeX, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { formatProjectName } from "../projectName";
import { officeModel, type OfficeAgent, type OfficeModel } from "../office/officeModel";
import type { OfficeProps } from "../office/index";
import { createOfficeSound, readSoundEnabled, writeSoundEnabled, type OfficeSound, type SoundKind } from "../officeShared/sound";
import { OfficeMenu } from "../officeShared/OfficeMenu";
import { OfficeVersionPicker } from "../officeShared/OfficeVersionPicker";
import { agentSummary, buildWorkspaceGroups, type CreativeWorkspace } from "./workspaceGroups";
import { TowersScene, type CreativeTip, type SceneCallbacks } from "./TowersScene";
import { TransitScene } from "./TransitScene";
import { OrbitsScene } from "./OrbitsScene";
import "../office/office.css";
import "../officeShared/officeShared.css";
import "./officeCreative.css";

export type CreativeStyle = "towers" | "transit" | "orbits";

const FOCUSABLE = "button:not([disabled]), select:not([disabled]), [role='button'][tabindex='0']";

function usePrefersReducedMotion() {
  const [reduced, setReduced] = useState(
    () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
  );
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!mq) return;
    const on = () => setReduced(mq.matches);
    mq.addEventListener?.("change", on);
    return () => mq.removeEventListener?.("change", on);
  }, []);
  return reduced;
}

function useCreativeSound(agents: readonly OfficeAgent[], muted: boolean): [boolean, () => void] {
  const [on, setOn] = useState(readSoundEnabled);
  const sound = useRef<OfficeSound | null>(null);
  const prev = useRef<Map<string, OfficeAgent["state"]> | null>(null);
  useEffect(() => () => { sound.current?.dispose(); sound.current = null; }, []);
  useEffect(() => {
    const next = new Map(agents.map(a => [a.id, a.state] as const));
    const before = prev.current;
    prev.current = next;
    if (!before || !on || muted) return;
    const cue: Partial<Record<OfficeAgent["state"], SoundKind>> = {
      "needs-you": "needs-you",
      done: "complete",
      failed: "fail",
      review: "review",
    };
    for (const [id, st] of next) {
      const k = cue[st];
      if (k && before.get(id) !== st) {
        try {
          sound.current ??= createOfficeSound();
          sound.current.setEnabled(true);
          sound.current.play(k);
        } catch (e) {
          console.warn("officeCreative.sound.failed", e);
        }
        break;
      }
    }
  }, [agents, on, muted]);
  const toggle = useCallback(() => setOn(v => { writeSoundEnabled(!v); return !v; }), []);
  return [on, toggle];
}

function Tooltip({ tip }: { tip: CreativeTip | null }) {
  if (!tip) return null;
  const style = { left: Math.max(12, tip.x), top: Math.max(12, tip.y) };
  if (tip.kind === "agent") {
    const a = tip.agent;
    return (
      <div className="oc-tooltip" role="tooltip" style={style}>
        <b>{a.title}</b>
        <span><i style={{ background: a.projectColor }} aria-hidden="true" />{a.projectName}</span>
        <span>{a.stateLabel}</span>
      </div>
    );
  }
  return (
    <div className="oc-tooltip" role="tooltip" style={style}>
      <b>{tip.project.name}</b>
      <span>{tip.workspace}</span>
      <span>{agentSummary(tip.project.agents)}</span>
    </div>
  );
}

function OrderPanel({
  groups,
  selected,
  renderTaskControls,
  floating,
  onListening,
}: {
  groups: readonly CreativeWorkspace[];
  selected: string | null;
  renderTaskControls?: OfficeProps["renderTaskControls"];
  floating?: boolean;
  onListening: (v: boolean) => void;
}) {
  const current = renderTaskControls && selected
    ? groups.flatMap(g => g.projects).find(p => p.id === selected)
    : undefined;
  if (!current || !renderTaskControls) return null;
  return (
    <div className={`oc-order${floating ? " oc-order-float" : ""}`} onClick={e => e.stopPropagation()}>
      <strong>{current.name}</strong>
      {renderTaskControls(current.id, onListening)}
    </div>
  );
}

function SceneBody({
  style,
  groups,
  model,
  callbacks,
}: {
  style: CreativeStyle;
  groups: readonly CreativeWorkspace[];
  model: OfficeModel;
  callbacks: SceneCallbacks;
}) {
  if (style === "towers") return <TowersScene groups={groups} model={model} callbacks={callbacks} />;
  if (style === "transit") return <TransitScene groups={groups} model={model} callbacks={callbacks} />;
  return <OrbitsScene groups={groups} model={model} callbacks={callbacks} />;
}

type RecentProps = { recentOnly: boolean; hidden: number; onToggle: () => void };

function Overlay({
  style,
  groups,
  model,
  recent,
  renderTaskControls,
  onOpenThread,
  onOpenCommander,
  onClose,
}: {
  style: CreativeStyle;
  groups: readonly CreativeWorkspace[];
  model: OfficeModel;
  recent: RecentProps;
  renderTaskControls?: OfficeProps["renderTaskControls"];
  onOpenThread: (id: string) => void;
  onOpenCommander?: () => void;
  onClose: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const reduced = usePrefersReducedMotion();
  const [motionPaused, setMotionPaused] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [tip, setTip] = useState<CreativeTip | null>(null);
  const [sound, toggleSound] = useCreativeSound(model.agents, false);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    close.current?.focus();
    return () => { previous?.focus?.(); };
  }, []);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); onClose(); return; }
    if ((e.target as HTMLElement).tagName === "SELECT" && e.key !== "Tab") return;
    if (e.key !== "Tab" || !root.current) return;
    const items = [...root.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (!items.length) return;
    const first = items[0]!, last = items[items.length - 1]!, active = document.activeElement;
    if (e.shiftKey && (active === first || !root.current.contains(active))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (active === last || !root.current.contains(active))) { e.preventDefault(); first.focus(); }
  };

  const callbacks: SceneCallbacks = {
    selectedProject: selected,
    onSelectProject: id => setSelected(s => (s === id ? null : id)),
    onOpenThread,
    onOpenCommander,
    onTip: setTip,
    paused: reduced || motionPaused,
    full: true,
  };

  const pauseLabel = motionPaused ? "Resume motion" : "Pause motion";
  const recentLabel = recent.recentOnly
    ? `Showing visible projects${recent.hidden ? ` (${recent.hidden} hidden)` : ""} — show all`
    : "Hide hidden projects";

  return createPortal(
    <div ref={root} className="office-creative-overlay" data-style={style} role="dialog" aria-modal="true" aria-label="Office" onKeyDown={onKeyDown}>
      <div className="office-creative-main" onClick={() => setSelected(null)}>
        <div className="office-creative-stage office-creative-stage-full">
          <SceneBody style={style} groups={groups} model={model} callbacks={callbacks} />
          <Tooltip tip={tip} />
        </div>
        <OrderPanel groups={groups} selected={selected} renderTaskControls={renderTaskControls} floating onListening={() => {}} />
      </div>
      <footer className="office-bar office-creative-bar">
        <span className="oc-sr" role="status">{model.summary}</span>
        <button type="button" className="office-btn" aria-label={recentLabel} title={recentLabel} aria-pressed={!recent.recentOnly} onClick={recent.onToggle}>
          {recent.recentOnly ? <EyeOff size={13} aria-hidden="true" /> : <Eye size={13} aria-hidden="true" />}
          {recent.recentOnly && recent.hidden > 0 && <span className="office-btn-count">{recent.hidden}</span>}
        </button>
        <button type="button" className="office-btn" aria-label={sound ? "Sound on — mute" : "Sound off — unmute"} title={sound ? "Sound on — mute" : "Sound off — unmute"} aria-pressed={sound} onClick={toggleSound}>
          {sound ? <Volume2 size={13} aria-hidden="true" /> : <VolumeX size={13} aria-hidden="true" />}
        </button>
        <button type="button" className="office-btn" aria-label={pauseLabel} title={pauseLabel} onClick={() => setMotionPaused(v => !v)}>
          {motionPaused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
        </button>
        <OfficeVersionPicker />
        <button ref={close} type="button" className="office-btn" aria-label="Close office" title="Close (Esc)" onClick={onClose}>
          <X size={13} aria-hidden="true" />
        </button>
      </footer>
    </div>,
    document.body,
  );
}

export function OfficeCreative({
  style,
  sessions,
  projects: sourceProjects,
  workspaces,
  projectNameUppercase = false,
  schedules,
  queuedThreadIds,
  now,
  variant,
  onOpenThread,
  onOpenCommander,
  onExpand,
  onClose,
  renderTaskControls,
  proposals,
}: OfficeProps & { style: CreativeStyle }) {
  const allProjects = useMemo(
    () => sourceProjects.map(p => ({ ...p, name: formatProjectName(p.name, projectNameUppercase) })),
    [sourceProjects, projectNameUppercase],
  );
  const clock = now ?? Date.now();
  const [recentOnly, setRecentOnly] = useState(true);
  const toggleRecent = useCallback(() => setRecentOnly(v => !v), []);
  const workplace = useMemo(
    () => allProjects.filter(p => p.kind !== "commander" && (p.kind as string | null | undefined) !== "manager"),
    [allProjects],
  );
  const visibleProjects = useMemo(
    () => (recentOnly ? workplace.filter(p => !p.dashboard_hidden) : workplace),
    [recentOnly, workplace],
  );
  // Keep commander in the model inputs so Master Chief shortcut works, while grouping excludes commander/manager.
  const modelProjects = useMemo(() => {
    const boss = allProjects.find(p => p.kind === "commander");
    return boss ? [boss, ...visibleProjects] : visibleProjects;
  }, [allProjects, visibleProjects]);

  const model = useMemo(
    () => officeModel(sessions, modelProjects, clock, schedules, queuedThreadIds, proposals),
    [sessions, modelProjects, clock, schedules, queuedThreadIds, proposals],
  );
  const groups = useMemo(
    () => buildWorkspaceGroups(visibleProjects, workspaces, model),
    [visibleProjects, workspaces, model],
  );

  const recent: RecentProps = { recentOnly, hidden: workplace.length - visibleProjects.length, onToggle: toggleRecent };
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [tip, setTip] = useState<CreativeTip | null>(null);
  const reduced = usePrefersReducedMotion();
  const [sound, toggleSound] = useCreativeSound(model.agents, expanded);

  const closeFull = useCallback(() => { setExpanded(false); onClose?.(); }, [onClose]);
  const openFromFull = useCallback((id: string) => { closeFull(); onOpenThread(id); }, [closeFull, onOpenThread]);
  const expand = useCallback(() => { setExpanded(true); onExpand?.(); }, [onExpand]);

  if (variant === "full") {
    return (
      <Overlay
        style={style}
        groups={groups}
        model={model}
        recent={recent}
        renderTaskControls={renderTaskControls}
        onOpenThread={openFromFull}
        onOpenCommander={onOpenCommander}
        onClose={closeFull}
      />
    );
  }

  const callbacks: SceneCallbacks = {
    selectedProject: selected,
    onSelectProject: id => setSelected(s => (s === id ? null : id)),
    onOpenThread,
    onOpenCommander,
    onTip: setTip,
    paused: reduced || expanded,
    full: false,
  };

  return (
    <section className="office-creative-mini" data-style={style} aria-label="Office">
      <div className="office-creative-stage" onClick={expand}>
        <span className="oc-sr" role="status">{model.summary}</span>
        <SceneBody style={style} groups={groups} model={model} callbacks={callbacks} />
        <Tooltip tip={tip} />
        <OfficeMenu
          recentOnly={recent.recentOnly}
          hidden={recent.hidden}
          onToggleRecent={recent.onToggle}
          sound={{ on: sound, onToggle: toggleSound }}
          onFullscreen={expand}
        />
      </div>
      <OrderPanel groups={groups} selected={selected} renderTaskControls={renderTaskControls} onListening={() => {}} />
      {expanded && (
        <Overlay
          style={style}
          groups={groups}
          model={model}
          recent={recent}
          renderTaskControls={renderTaskControls}
          onOpenThread={openFromFull}
          onOpenCommander={onOpenCommander}
          onClose={closeFull}
        />
      )}
    </section>
  );
}
