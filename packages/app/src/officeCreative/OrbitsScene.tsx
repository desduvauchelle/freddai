import type { CSSProperties, MouseEvent } from "react";
import type { OfficeModel } from "../office/officeModel";
import { STATE_PALETTE, hashString, type CreativeWorkspace } from "./workspaceGroups";
import type { SceneCallbacks } from "./TowersScene";

function positionFromEvent(e: MouseEvent<HTMLElement>) {
  const stage = e.currentTarget.closest(".office-creative-stage");
  const sr = stage?.getBoundingClientRect();
  const r = e.currentTarget.getBoundingClientRect();
  return sr
    ? { x: r.left - sr.left + r.width / 2, y: r.top - sr.top }
    : { x: r.left + r.width / 2, y: r.top };
}

/** Deterministic circular positions for planets inside a 260x220 workspace constellation system. */
function planetCoords(index: number, total: number, cx: number, cy: number): { x: number; y: number; rx: number; ry: number } {
  if (total === 1) return { x: cx, y: cy - 58, rx: 64, ry: 56 };
  const innerMax = 5;
  const ring = index < innerMax ? 0 : 1;
  const ringTotal = ring === 0 ? Math.min(total, innerMax) : total - innerMax;
  const ringIdx = ring === 0 ? index : index - innerMax;
  const rx = ring === 0 ? 84 : 114;
  const ry = ring === 0 ? 64 : 88;
  const angleOffset = ring === 0 ? -Math.PI / 2 : -Math.PI / 2 + Math.PI / Math.max(2, ringTotal);
  const angle = angleOffset + (ringIdx / ringTotal) * Math.PI * 2;
  return {
    x: cx + Math.cos(angle) * rx,
    y: cy + Math.sin(angle) * ry,
    rx,
    ry,
  };
}

/**
 * Concept 3: ORBITS — Living Constellation Observatory.
 * Each Workspace is a star system with a central glowing sun and engraved brass/nebula orbital ring.
 * Each Project is a planet on that ring with orbiting luminous agent satellites (hover pauses orbit for effortless clicking).
 */
export function OrbitsScene({
  groups,
  model,
  callbacks,
}: {
  groups: readonly CreativeWorkspace[];
  model: OfficeModel;
  callbacks: SceneCallbacks;
}) {
  const { selectedProject, onSelectProject, onOpenThread, onOpenCommander, onTip, paused, full } = callbacks;
  const maxSats = full ? 6 : 4;

  return (
    <div className="oo-scene" data-paused={paused || undefined} data-full={full || undefined}>
      {/* Background observatory astrolabe arcs + gentle dust motes */}
      <div className="oo-cosmos" aria-hidden="true">
        <span className="oo-mote oo-mote-1" />
        <span className="oo-mote oo-mote-2" />
        <span className="oo-mote oo-mote-3" />
        <span className="oo-mote oo-mote-4" />
        <span className="oo-mote oo-mote-5" />
        <span className="oo-mote oo-mote-6" />
      </div>

      {/* Top status bar */}
      <div className="oc-hud" onClick={e => e.stopPropagation()}>
        <span className="oc-hud-pill" data-live={model.agents.some(a => a.state === "working") || undefined}>
          <span className="oc-hud-dot" />
          <span>{model.summary}</span>
        </span>
        {model.commander && onOpenCommander && (
          <button
            type="button"
            className="oc-hud-btn"
            data-working={model.commander.state === "working" || undefined}
            onClick={e => { e.stopPropagation(); onOpenCommander(); }}
            title={`${model.commander.name} · ${model.commander.stateLabel}`}
          >
            <span className="oc-hud-crown" aria-hidden="true">✦</span>
            <span>{model.commander.name}</span>
          </button>
        )}
      </div>

      {/* Workspace constellation systems */}
      <div className="oo-systems" role="list" aria-label="Workspace star systems">
        {groups.length === 0 ? (
          <div className="oc-empty">No visible projects — show hidden projects in Workspace options.</div>
        ) : (
          groups.map(ws => {
            const cx = 136;
            const cy = 104;
            const hasOuterRing = ws.projects.length > 5;
            const wsLive = ws.workingCount > 0 || ws.needsYouCount > 0 || ws.failedCount > 0;
            const wsState =
              ws.failedCount > 0 ? "failed" :
              ws.needsYouCount > 0 ? "needs-you" :
              ws.workingCount > 0 ? "working" : "idle";

            return (
              <section
                key={ws.id}
                role="listitem"
                aria-label={`${ws.name} star system`}
                className="oo-system"
                data-live={wsLive || undefined}
                data-state={wsState}
                style={{ "--ws-color": ws.color } as CSSProperties}
                onClick={e => e.stopPropagation()}
              >
                {/* SVG orbital rings + constellation sightlines */}
                <svg className="oo-rings" viewBox="0 0 272 208" aria-hidden="true">
                  <ellipse cx={cx} cy={cy} rx="84" ry="64" className="oo-ring oo-ring-main" />
                  {hasOuterRing && <ellipse cx={cx} cy={cy} rx="114" ry="88" className="oo-ring oo-ring-outer" />}
                  {ws.projects.map((proj, pi) => {
                    const pos = planetCoords(pi, ws.projects.length, cx, cy);
                    return (
                      <line
                        key={proj.id}
                        x1={cx}
                        y1={cy}
                        x2={pos.x}
                        y2={pos.y}
                        className="oo-spoke"
                        data-active={proj.active || undefined}
                      />
                    );
                  })}
                </svg>

                {/* Central workspace star */}
                <div className="oo-star" style={{ left: `${(cx / 272) * 100}%`, top: `${(cy / 208) * 100}%` }}>
                  <span className="oo-star-corona" aria-hidden="true" />
                  <span className="oo-star-core" aria-hidden="true" />
                  <span className="oo-star-name" title={ws.name}>{ws.name}</span>
                </div>

                {/* Project planets + orbiting agent satellites */}
                {ws.projects.map((proj, pi) => {
                  const pos = planetCoords(pi, ws.projects.length, cx, cy);
                  const leftPct = `${(pos.x / 272) * 100}%`;
                  const topPct = `${(pos.y / 208) * 100}%`;
                  const pState =
                    proj.failedCount > 0 ? "failed" :
                    proj.needsYouCount > 0 ? "needs-you" :
                    proj.workingCount > 0 ? "working" :
                    proj.queuedCount > 0 ? "starting" :
                    proj.doneCount > 0 ? "done" : "idle";
                  const isSelected = selectedProject === proj.id;
                  const shown = proj.agents.slice(0, maxSats);
                  const overflow = proj.agents.length - shown.length;

                  return (
                    <div
                      key={proj.id}
                      className="oo-planet-wrap"
                      data-state={pState}
                      data-selected={isSelected || undefined}
                      style={{ left: leftPct, top: topPct, "--p-color": proj.color } as CSSProperties}
                    >
                      {/* Orbiting agent satellites around this planet */}
                      {shown.map((a, ai) => {
                        const orbiting = a.state === "working" || a.state === "starting";
                        const radius = 21 + (ai % 2) * 6;
                        const dur = `${(3.6 + (hashString(a.id) % 5) * 0.7).toFixed(2)}s`;
                        const startDeg = `${Math.round((ai / Math.max(1, shown.length)) * 360)}deg`;
                        return (
                          <span
                            key={a.id}
                            className="oo-sat-track"
                            data-orbiting={orbiting || undefined}
                            data-state={a.state}
                            style={{
                              "--sat-r": `${radius}px`,
                              "--sat-dur": dur,
                              "--sat-deg": startDeg,
                              "--sat-color": STATE_PALETTE[a.state],
                            } as CSSProperties}
                          >
                            <button
                              type="button"
                              className="oo-sat"
                              data-state={a.state}
                              aria-label={`${a.projectName} · ${a.title} · ${a.stateLabel}`}
                              onClick={e => { e.stopPropagation(); onOpenThread(a.threadId); }}
                              onMouseEnter={e => { e.stopPropagation(); onTip({ kind: "agent", agent: a, ...positionFromEvent(e) }); }}
                              onMouseLeave={e => { e.stopPropagation(); onTip(null); }}
                            >
                              {a.state === "needs-you" ? (a.tag ? `?${a.tag}` : "?") : a.state === "failed" ? "!" : a.state === "done" || a.state === "review" ? "✓" : ""}
                            </button>
                          </span>
                        );
                      })}

                      {/* Project planet core button */}
                      <button
                        type="button"
                        className="oo-planet"
                        aria-label={`${proj.name} planet`}
                        onClick={e => { e.stopPropagation(); onSelectProject(proj.id); }}
                        onMouseEnter={e => onTip({ kind: "project", project: proj, workspace: ws.name, ...positionFromEvent(e) })}
                        onMouseLeave={() => onTip(null)}
                      >
                        <span className="oo-planet-halo" aria-hidden="true" />
                        <span className="oo-planet-sphere" aria-hidden="true" />
                        {overflow > 0 && <span className="oo-planet-more">+{overflow}</span>}
                      </button>

                      {/* Clean readable project name (no counters on title sign) */}
                      <span className="oo-planet-label" title={proj.name}>{proj.name}</span>
                    </div>
                  );
                })}
              </section>
            );
          })
        )}
      </div>
    </div>
  );
}
