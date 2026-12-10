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

function lineCode(name: string, index: number): string {
  const words = name.trim().split(/[\s\-_]+/).filter(Boolean);
  if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase();
  if (words.length === 1 && words[0].length >= 2) return words[0].slice(0, 2).toUpperCase();
  return `L${index + 1}`;
}

/**
 * Concept 2: TRANSIT — Living Metro / Studio Flow Map.
 * Each Workspace is a colored Metro Line.
 * Each Project is a Station along that line with a clean readable station sign.
 * Active agents are animated express trains gliding across the rail plus steady platform capsules for easy clicking.
 */
export function TransitScene({
  groups,
  model,
  callbacks,
}: {
  groups: readonly CreativeWorkspace[];
  model: OfficeModel;
  callbacks: SceneCallbacks;
}) {
  const { selectedProject, onSelectProject, onOpenThread, onOpenCommander, onTip, paused, full } = callbacks;
  const maxCapsules = full ? 6 : 4;

  return (
    <div className="om-scene" data-paused={paused || undefined} data-full={full || undefined}>
      {/* Subtle Vignelli architectural map grid */}
      <div className="om-grid" aria-hidden="true" />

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
            <span className="oc-hud-crown" aria-hidden="true">◆</span>
            <span>{model.commander.name}</span>
          </button>
        )}
      </div>

      {/* Metro lines list */}
      <div className="om-lines" role="list" aria-label="Workspace transit lines">
        {groups.length === 0 ? (
          <div className="oc-empty">No visible projects — show hidden projects in Workspace options.</div>
        ) : (
          groups.map((ws, wi) => {
            const movingAgents = ws.projects.flatMap(p => p.agents.filter(a => a.state === "working" || a.state === "starting"));
            const lineState =
              ws.failedCount > 0 ? "failed" :
              ws.needsYouCount > 0 ? "needs-you" :
              ws.workingCount > 0 ? "working" : "idle";

            return (
              <section
                key={ws.id}
                role="listitem"
                aria-label={`${ws.name} transit line`}
                className="om-line"
                data-state={lineState}
                style={{ "--ws-color": ws.color } as CSSProperties}
                onClick={e => e.stopPropagation()}
              >
                {/* Metro line terminus pill */}
                <div className="om-terminus">
                  <span className="om-line-badge">{lineCode(ws.name, wi)}</span>
                  <span className="om-line-name" title={ws.name}>{ws.name}</span>
                </div>

                {/* Track corridor with animated express trains + project stations */}
                <div className="om-corridor">
                  {/* Continuous horizontal rail */}
                  <div className="om-rail" aria-hidden="true">
                    <div className="om-rail-core" />
                    {/* Animated glowing express trains running along active workspace tracks */}
                    {movingAgents.slice(0, 6).map((a, ti) => {
                      const dur = `${(3.8 + (hashString(a.id) % 5) * 0.75).toFixed(2)}s`;
                      const delay = `-${((ti * 1.15) + (hashString(a.id) % 7) * 0.3).toFixed(2)}s`;
                      const reverse = ti % 2 === 1;
                      return (
                        <span
                          key={a.id}
                          className="om-train-lane"
                          data-reverse={reverse || undefined}
                          style={{ "--train-dur": dur, "--train-delay": delay, "--train-color": a.projectColor } as CSSProperties}
                        >
                          <span className="om-train" />
                        </span>
                      );
                    })}
                  </div>

                  {/* Stations along the rail */}
                  <div className="om-stations">
                    {ws.projects.map(proj => {
                      const stationState =
                        proj.failedCount > 0 ? "failed" :
                        proj.needsYouCount > 0 ? "needs-you" :
                        proj.workingCount > 0 ? "working" :
                        proj.queuedCount > 0 ? "starting" :
                        proj.doneCount > 0 ? "done" : "idle";
                      const isSelected = selectedProject === proj.id;
                      const shown = proj.agents.slice(0, maxCapsules);
                      const overflow = proj.agents.length - shown.length;

                      return (
                        <div
                          key={proj.id}
                          className="om-station"
                          data-state={stationState}
                          data-selected={isSelected || undefined}
                          style={{ "--p-color": proj.color } as CSSProperties}
                        >
                          {/* Clean readable project station sign (no counters on title sign) */}
                          <button
                            type="button"
                            className="om-station-btn"
                            aria-label={`${proj.name} station`}
                            onClick={e => { e.stopPropagation(); onSelectProject(proj.id); }}
                            onMouseEnter={e => onTip({ kind: "project", project: proj, workspace: ws.name, ...positionFromEvent(e) })}
                            onMouseLeave={() => onTip(null)}
                          >
                            <span className="om-station-label" title={proj.name}>{proj.name}</span>
                            <span className="om-node" aria-hidden="true">
                              {(stationState === "working" || stationState === "needs-you" || stationState === "failed") && (
                                <span className="om-node-ripple" />
                              )}
                              <span className="om-node-core" />
                            </span>
                          </button>

                          {/* Platform agent capsules — rock-steady click targets beneath the station */}
                          {shown.length > 0 && (
                            <div className="om-platform">
                              {shown.map(a => (
                                <button
                                  key={a.id}
                                  type="button"
                                  className="om-capsule"
                                  data-state={a.state}
                                  style={{ "--cap-color": STATE_PALETTE[a.state] } as CSSProperties}
                                  aria-label={`${a.projectName} · ${a.title} · ${a.stateLabel}`}
                                  onClick={e => { e.stopPropagation(); onOpenThread(a.threadId); }}
                                  onMouseEnter={e => { e.stopPropagation(); onTip({ kind: "agent", agent: a, ...positionFromEvent(e) }); }}
                                  onMouseLeave={e => { e.stopPropagation(); onTip(null); }}
                                >
                                  <span className="om-capsule-dot" aria-hidden="true" />
                                  <span className="om-capsule-glyph" aria-hidden="true">
                                    {a.state === "working" ? "▸▸" : a.state === "needs-you" ? (a.tag ? `?${a.tag}` : "?") : a.state === "failed" ? "!" : a.state === "starting" ? "···" : "✓"}
                                  </span>
                                </button>
                              ))}
                              {overflow > 0 && <span className="om-more">+{overflow}</span>}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </section>
            );
          })
        )}
      </div>
    </div>
  );
}
