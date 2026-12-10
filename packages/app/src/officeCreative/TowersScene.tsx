import type { CSSProperties, MouseEvent } from "react";
import type { OfficeAgent, OfficeModel } from "../office/officeModel";
import { STATE_PALETTE, agentSummary, hashString, type CreativeProject, type CreativeWorkspace } from "./workspaceGroups";

export type CreativeTip =
  | { kind: "agent"; agent: OfficeAgent; x: number; y: number }
  | { kind: "project"; project: CreativeProject; workspace: string; x: number; y: number };

export type SceneCallbacks = {
  selectedProject: string | null;
  onSelectProject: (projectId: string) => void;
  onOpenThread: (threadId: string) => void;
  onOpenCommander?: () => void;
  onTip: (tip: CreativeTip | null) => void;
  paused: boolean;
  full: boolean;
};

/** Miniature architectural studio worker SVG — expressive silhouettes that type, wave, or glow by state. */
function StudioWorker({ agent, idx }: { agent: OfficeAgent; idx: number }) {
  const tone = STATE_PALETTE[agent.state];
  const skin = ["#f3cfa9", "#e0ac84", "#c68b59", "#8d5b3e"][agent.variant % 4];
  const working = agent.state === "working" || agent.state === "starting";
  const needs = agent.state === "needs-you";
  const failed = agent.state === "failed";
  const done = agent.state === "done" || agent.state === "review";
  const delay = `${((hashString(agent.id) % 12) * 0.14).toFixed(2)}s`;

  return (
    <span className="ot-worker-wrap" data-state={agent.state} style={{ "--w-delay": delay } as CSSProperties}>
      <svg viewBox="0 0 32 30" className="ot-worker-svg" aria-hidden="true">
        {/* Desk + glowing monitor */}
        <rect x="2" y="21" width="28" height="3" rx="1.2" className="ot-desk-top" />
        <rect x="5" y="24" width="2.2" height="5" rx="0.8" className="ot-desk-leg" />
        <rect x="24.8" y="24" width="2.2" height="5" rx="0.8" className="ot-desk-leg" />
        {/* Laptop / screen */}
        <path d="M18 21 L20.5 14.5 L27 14.5 L25 21 Z" className="ot-screen-shell" />
        <path
          d="M19.3 20 L21.2 15.5 L25.8 15.5 L24.2 20 Z"
          fill={working ? tone : needs ? "#fbbf24" : failed ? "#f87171" : done ? "#34d399" : "#64748b"}
          opacity={working || needs || failed ? 0.92 : 0.55}
        />
        {working && (
          <g className="ot-spark-lines">
            <line x1="21" y1="12.5" x2="22.5" y2="10" stroke={tone} strokeWidth="1.4" strokeLinecap="round" />
            <line x1="24.5" y1="12.8" x2="26.5" y2="11" stroke={tone} strokeWidth="1.2" strokeLinecap="round" />
          </g>
        )}
        {/* Worker torso + head */}
        <g className="ot-worker-body">
          <rect x="7" y="13.5" width="9" height="8" rx="3.5" fill={agent.projectColor} />
          <circle cx="11.5" cy="9.2" r="3.6" fill={skin} />
          {/* Hair cap */}
          <path d="M8 8.4 C8.4 5.2 14.6 5.2 15 8.4 C13.5 7.3 9.5 7.3 8 8.4 Z" fill={["#2c2536", "#5c3d2e", "#b57c3a", "#1e293b"][(agent.variant + idx) % 4]} />
          {/* Typing arms or raised hand */}
          {needs ? (
            <path d="M15 15 L18.5 9.5" stroke={skin} strokeWidth="2.1" strokeLinecap="round" className="ot-wave-arm" />
          ) : (
            <path d="M14.5 16.5 L18.5 19" stroke={skin} strokeWidth="2" strokeLinecap="round" className={working ? "ot-type-arm" : undefined} />
          )}
        </g>
      </svg>
      {(needs || failed || done) && (
        <span className="ot-worker-badge" data-state={agent.state}>
          {needs ? (agent.tag ? `?${agent.tag}` : "?") : failed ? "!" : "✓"}
        </span>
      )}
    </span>
  );
}

function positionFromEvent(e: MouseEvent<HTMLElement>) {
  const stage = e.currentTarget.closest(".office-creative-stage");
  const sr = stage?.getBoundingClientRect();
  const r = e.currentTarget.getBoundingClientRect();
  return sr
    ? { x: r.left - sr.left + r.width / 2, y: r.top - sr.top }
    : { x: r.left + r.width / 2, y: r.top };
}

/**
 * Concept 1: TOWERS — Architectural Cutaway Skyline.
 * Each Workspace is a modern cutaway building with its own rooftop crown and gliding glass elevator.
 * Each Project is a lit cutaway floor with animated miniature studio workers.
 */
export function TowersScene({
  groups,
  model,
  callbacks,
}: {
  groups: readonly CreativeWorkspace[];
  model: OfficeModel;
  callbacks: SceneCallbacks;
}) {
  const { selectedProject, onSelectProject, onOpenThread, onOpenCommander, onTip, paused, full } = callbacks;
  const maxShown = full ? 8 : 5;

  return (
    <div className="ot-scene" data-paused={paused || undefined} data-full={full || undefined}>
      {/* Ambient sky layer: drifting clouds (light) + soft stars (dark) */}
      <div className="ot-sky" aria-hidden="true">
        <span className="ot-cloud ot-cloud-1" />
        <span className="ot-cloud ot-cloud-2" />
        <span className="ot-cloud ot-cloud-3" />
        <span className="ot-star ot-star-1" />
        <span className="ot-star ot-star-2" />
        <span className="ot-star ot-star-3" />
        <span className="ot-star ot-star-4" />
        <span className="ot-star ot-star-5" />
      </div>

      {/* Subtle status ribbon top-left */}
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
            <span className="oc-hud-crown" aria-hidden="true">★</span>
            <span>{model.commander.name}</span>
          </button>
        )}
      </div>

      {/* Skyline of workspace buildings */}
      <div className="ot-skyline" role="list" aria-label="Workspace towers">
        {groups.length === 0 ? (
          <div className="oc-empty">No visible projects — show hidden projects in Workspace options.</div>
        ) : (
          groups.map((ws, wi) => {
            const wsActive = ws.workingCount > 0 || ws.needsYouCount > 0 || ws.failedCount > 0;
            const beaconState = ws.failedCount > 0 ? "failed" : ws.needsYouCount > 0 ? "needs-you" : ws.workingCount > 0 ? "working" : "idle";
            const roofStyle = wi % 3; // 0: terraced spire, 1: sloped skylight, 2: stepped penthouse
            const elevDur = `${Math.max(4.5, ws.projects.length * 1.9).toFixed(1)}s`;
            return (
              <article
                key={ws.id}
                role="listitem"
                aria-label={`${ws.name} workspace tower`}
                className="ot-tower"
                data-active={wsActive || undefined}
                data-roof={roofStyle}
                style={{ "--ws-color": ws.color } as CSSProperties}
                onClick={e => e.stopPropagation()}
              >
                {/* Rooftop architectural crown + workspace sign */}
                <header className="ot-roof">
                  <div className="ot-roof-antenna" aria-hidden="true">
                    <span className="ot-beacon" data-state={beaconState} />
                  </div>
                  <div className="ot-roof-sign">
                    <span className="ot-ws-dot" />
                    <span className="ot-ws-name">{ws.name}</span>
                  </div>
                </header>

                {/* Building shaft: floors on left, animated glass elevator shaft on right */}
                <div className="ot-building">
                  <div className="ot-floors">
                    {ws.projects.map(proj => {
                      const shown = proj.agents.slice(0, maxShown);
                      const overflow = proj.agents.length - shown.length;
                      const floorState =
                        proj.failedCount > 0 ? "failed" :
                        proj.needsYouCount > 0 ? "needs-you" :
                        proj.workingCount > 0 ? "working" :
                        proj.queuedCount > 0 ? "starting" :
                        proj.doneCount > 0 ? "done" : "idle";
                      const isSelected = selectedProject === proj.id;

                      return (
                        <div
                          key={proj.id}
                          className="ot-floor"
                          data-state={floorState}
                          data-selected={isSelected || undefined}
                          style={{ "--p-color": proj.color } as CSSProperties}
                          onClick={e => { e.stopPropagation(); onSelectProject(proj.id); }}
                          onMouseEnter={e => onTip({ kind: "project", project: proj, workspace: ws.name, ...positionFromEvent(e) })}
                          onMouseLeave={() => onTip(null)}
                        >
                          {/* Floor architectural accent + clean project title sign (no counters on title sign) */}
                          <div className="ot-floor-sign">
                            <span className="ot-floor-stripe" aria-hidden="true" />
                            <span className="ot-floor-name" title={proj.name}>{proj.name}</span>
                          </div>

                          {/* Cutaway glass studio interior */}
                          <div className="ot-studio">
                            {shown.length > 0 ? (
                              <div className="ot-workers">
                                {shown.map((a, ai) => (
                                  <button
                                    key={a.id}
                                    type="button"
                                    className="ot-worker-btn"
                                    aria-label={`${a.projectName} · ${a.title} · ${a.stateLabel}`}
                                    onClick={e => { e.stopPropagation(); onOpenThread(a.threadId); }}
                                    onMouseEnter={e => { e.stopPropagation(); onTip({ kind: "agent", agent: a, ...positionFromEvent(e) }); }}
                                    onMouseLeave={e => { e.stopPropagation(); onTip(null); }}
                                  >
                                    <StudioWorker agent={a} idx={ai} />
                                  </button>
                                ))}
                                {overflow > 0 && <span className="ot-overflow" aria-label={`${overflow} more agents`}>+{overflow}</span>}
                              </div>
                            ) : (
                              <div className="ot-quiet-room" aria-hidden="true">
                                <span className="ot-quiet-desk" />
                                <span className="ot-quiet-plant" />
                              </div>
                            )}
                            {proj.cards.length > 0 && (
                              <span className="ot-sticky" title={`${proj.cards.length} pending proposal${proj.cards.length === 1 ? "" : "s"}`} aria-hidden="true" />
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Glass elevator shaft running vertically beside the floors */}
                  <div className="ot-elevator-shaft" aria-hidden="true" data-moving={wsActive || undefined}>
                    <div className="ot-elevator-rail" />
                    <div className="ot-elevator-track" style={{ "--elev-dur": elevDur } as CSSProperties}>
                      <div className="ot-elevator-car">
                        <span className="ot-elevator-glow" />
                      </div>
                    </div>
                  </div>
                </div>

                {/* Lobby ground plinth */}
                <div className="ot-plinth" aria-hidden="true">
                  <span className="ot-door" />
                </div>
              </article>
            );
          })
        )}
      </div>

      {/* Landscaped street plaza with gentle courier pulses */}
      <div className="ot-plaza" aria-hidden="true">
        <span className="ot-plaza-pulse ot-plaza-pulse-1" />
        <span className="ot-plaza-pulse ot-plaza-pulse-2" />
      </div>
    </div>
  );
}
