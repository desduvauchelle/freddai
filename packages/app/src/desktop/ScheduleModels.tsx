import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { Input } from "@freddai/ui/components/input";
import { ComposerAgentPicker, type AssistantOption } from "./ComposerAgentPicker";
import type { AgentSelection, Model } from "./agent-selection";
import type { ModelConfiguration } from "./model-levels";
import { agentDisplayName } from "./types";
import { useEffect, useRef } from "react";
import type { Account, ScheduleModel, ScheduleProblem } from "./types";

export const MAX_SCHEDULE_MODELS = 5;
type AccountLike = { id: string; name: string; provider: string; color?: string };
export type ScheduleModelsProps = {
  models: ScheduleModel[];
  /** The schedule's current account; entry 1 starts on it. */
  account: string;
  accounts: AccountLike[];
  /** Desktop: the Tauri model catalog is available. Mobile passes `loadModels` instead. */
  native: boolean;
  loadModels?: (account: string, project: string) => Promise<Model[]>;
  /** The schedule's project; mobile needs it to ask the Mac for a catalog. */
  project?: string;
  modelConfiguration?: ModelConfiguration;
  disabled?: boolean;
  onChange: (models: ScheduleModel[]) => void;
  /** Opt-in desktop editor layout: compact icon buttons and a proper small limit input with an attached % suffix. Unset keeps the original row markup (companion). */
  editor?: boolean;
  /** The schedule's missing agent/model: highlights the broken entry (`entry`, or the single picker) with an inline error. */
  problem?: ScheduleProblem | null;
};
const toSelection = (m: ScheduleModel): AgentSelection => ({ model: m.model || "", effort: m.effort || "default", speed: m.speed === "fast" ? "fast" : undefined });

/** Ordered model sequence for a routine: the first entry is primary, later ones are used while the ones above are running low on usage. Each row is the shared ComposerAgentPicker. */
const entrySignature = (m?: ScheduleModel) => JSON.stringify([m?.account ?? null, m?.model ?? null, m?.effort ?? null, m?.speed ?? null]);

export function ScheduleModels({ models, project = "", account, accounts, native, loadModels, modelConfiguration, disabled = false, onChange, editor = false, problem: savedProblem = null }: ScheduleModelsProps) {
  // The problem was computed by the host for the entry as saved. Once the user edits that entry (or reorders/removes it)
  // the message describes a selection that is no longer on screen, so drop it; the host re-validates on save.
  const baseline = useRef<{ problem: ScheduleProblem | null; signature: string }>({ problem: null, signature: "" });
  if (baseline.current.problem !== savedProblem) baseline.current = { problem: savedProblem, signature: entrySignature(models[savedProblem?.entry ?? 0]) };
  const problem = savedProblem && entrySignature(models[savedProblem.entry ?? 0]) === baseline.current.signature ? savedProblem : null;
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => { if (problem) root.current?.scrollIntoView?.({ block: "center" }); }, [problem]);
  const broken = problem ? problem.entry ?? 0 : -1;
  const problemNote = problem && <p role="alert" className="schedule-model-problem text-destructive text-sm">{problem.message}</p>;
  const options: AssistantOption[] = accounts.map(a => ({ id: a.id, label: agentDisplayName(a), provider: a.provider, color: a.color, account: a.color ? a as unknown as Account : undefined }));
  const set = (i: number, patch: Partial<ScheduleModel>) => onChange(models.map((m, j) => j === i ? { ...m, ...patch } : m));
  const move = (i: number, by: -1 | 1) => { const next = [...models]; [next[i], next[i + by]] = [next[i + by], next[i]]; onChange(next); };
  const addFallback = () => onChange([...models, { account: models[models.length - 1].account, model: null, effort: null, speed: null, reserve_percent: 10 }]);
  if (!models.length) return <div ref={root} className="schedule-models" role="group" aria-label="Model" data-problem={problem ? "" : undefined}>
    <span className="schedule-models-title">Model</span>
    {problemNote}
    <p className="capture-help">Uses the project’s model.</p>
    <div className="capture-controls"><Button type="button" size="sm" variant="outline" disabled={disabled || !account} onClick={() => onChange([{ account, model: null, effort: null, speed: null, reserve_percent: 10 }])}>Choose a model</Button></div>
  </div>;
  return <div ref={root} className="schedule-models" role="group" aria-label="Model" data-problem={problem ? "" : undefined}>
    <span className="schedule-models-title">Model</span>
    {problem && models.length === 1 && <div className="capture-controls"><Button type="button" size="sm" variant="outline" disabled={disabled} onClick={addFallback}><Plus size={14} />Add fallback</Button></div>}
    {models.map((entry, i) => {
      const option = options.find(o => o.id === entry.account);
      return <div className={i === broken ? "schedule-model-row border border-destructive rounded-md p-2" : "schedule-model-row"} key={i} data-problem={i === broken ? "" : undefined} aria-invalid={i === broken || undefined}>
        <span className="schedule-model-position" aria-hidden="true">{i + 1}</span>
        <ComposerAgentPicker options={options} agent={entry.account} account={option?.account} provider={option?.provider} native={native}
          loadModels={loadModels ? () => loadModels(entry.account, project) : undefined} modelConfiguration={modelConfiguration} disabled={disabled}
          value={toSelection(entry)} onAgentChange={(id, model) => set(i, { account: id, model, effort: null, speed: null })}
          onChange={v => set(i, { model: v.model || null, effort: v.effort === "default" ? null : v.effort, speed: v.speed === "fast" ? "fast" : null })} />
        {editor ? <span className="schedule-model-actions">
          <Button type="button" size="icon-sm" variant="ghost" aria-label={`Move model ${i + 1} up`} disabled={disabled || i === 0} onClick={() => move(i, -1)}><ArrowUp size={14} /></Button>
          <Button type="button" size="icon-sm" variant="ghost" aria-label={`Move model ${i + 1} down`} disabled={disabled || i === models.length - 1} onClick={() => move(i, 1)}><ArrowDown size={14} /></Button>
          <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove model ${i + 1}`} disabled={disabled} onClick={() => onChange(models.filter((_, j) => j !== i))}><X size={14} /></Button>
        </span> : <>
        <Button type="button" size="icon" variant="ghost" aria-label={`Move model ${i + 1} up`} disabled={disabled || i === 0} onClick={() => move(i, -1)}><ArrowUp size={14} /></Button>
        <Button type="button" size="icon" variant="ghost" aria-label={`Move model ${i + 1} down`} disabled={disabled || i === models.length - 1} onClick={() => move(i, 1)}><ArrowDown size={14} /></Button>
        <Button type="button" size="icon" variant="ghost" aria-label={`Remove model ${i + 1}`} disabled={disabled} onClick={() => onChange(models.filter((_, j) => j !== i))}><X size={14} /></Button>
        </>}
        {editor ? <label className="schedule-model-limit"><span>Remaining limit</span><span className="schedule-model-limit-field"><Input aria-label={`Model ${i + 1} remaining usage limit`} type="number" min={0} max={100} required disabled={disabled} value={Number.isNaN(entry.reserve_percent) ? "" : entry.reserve_percent ?? 10} onChange={e => set(i, { reserve_percent: e.target.valueAsNumber })} /><span className="schedule-model-limit-suffix" aria-hidden="true">%</span></span></label>
        : <label style={{ marginLeft: "auto" }}>Remaining limit <input aria-label={`Model ${i + 1} remaining usage limit`} type="number" min={0} max={100} required disabled={disabled} style={{ width: "4em" }} value={Number.isNaN(entry.reserve_percent) ? "" : entry.reserve_percent ?? 10} onChange={e => set(i, { reserve_percent: e.target.valueAsNumber })} />%</label>}
        {i === broken && problemNote}
        <p className="capture-help">{i === 0 ? "Primary model." : "Used when earlier models reach their usage limits."}</p>
      </div>;
    })}
    <div className="capture-controls"><Button type="button" size="sm" variant="outline" disabled={disabled || models.length >= MAX_SCHEDULE_MODELS} onClick={addFallback}><Plus size={14} />Add fallback model</Button></div>
    {models.length >= MAX_SCHEDULE_MODELS && <p className="capture-help">Up to {MAX_SCHEDULE_MODELS} models.</p>}
  </div>;
}
