import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { ComposerAgentPicker, type AssistantOption } from "./ComposerAgentPicker";
import type { AgentSelection, Model } from "./agent-selection";
import type { ModelConfiguration } from "./model-levels";
import { agentDisplayName } from "./types";
import type { Account, ScheduleModel } from "./types";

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
};
const toSelection = (m: ScheduleModel): AgentSelection => ({ model: m.model || "", effort: m.effort || "default", speed: m.speed === "fast" ? "fast" : undefined });

/** Ordered model sequence for a routine: the first entry is primary, later ones are used while the ones above are running low on usage. Each row is the shared ComposerAgentPicker. */
export function ScheduleModels({ models, project = "", account, accounts, native, loadModels, modelConfiguration, disabled = false, onChange }: ScheduleModelsProps) {
  const options: AssistantOption[] = accounts.map(a => ({ id: a.id, label: agentDisplayName(a), provider: a.provider, color: a.color, account: a.color ? a as unknown as Account : undefined }));
  const set = (i: number, patch: Partial<ScheduleModel>) => onChange(models.map((m, j) => j === i ? { ...m, ...patch } : m));
  const move = (i: number, by: -1 | 1) => { const next = [...models]; [next[i], next[i + by]] = [next[i + by], next[i]]; onChange(next); };
  if (!models.length) return <div className="schedule-models" role="group" aria-label="Model">
    <span className="schedule-models-title">Model</span>
    <p className="capture-help">Uses the project’s model.</p>
    <div className="capture-controls"><Button type="button" size="sm" variant="outline" disabled={disabled || !account} onClick={() => onChange([{ account, model: null, effort: null, speed: null, reserve_percent: 10 }])}>Choose a model</Button></div>
  </div>;
  return <div className="schedule-models" role="group" aria-label="Model">
    <span className="schedule-models-title">Model</span>
    {models.map((entry, i) => {
      const option = options.find(o => o.id === entry.account);
      return <div className="schedule-model-row" key={i}>
        <span className="schedule-model-position" aria-hidden="true">{i + 1}</span>
        <ComposerAgentPicker options={options} agent={entry.account} account={option?.account} provider={option?.provider} native={native}
          loadModels={loadModels ? () => loadModels(entry.account, project) : undefined} modelConfiguration={modelConfiguration} disabled={disabled}
          value={toSelection(entry)} onAgentChange={(id, model) => set(i, { account: id, model, effort: null, speed: null })}
          onChange={v => set(i, { model: v.model || null, effort: v.effort === "default" ? null : v.effort, speed: v.speed === "fast" ? "fast" : null })} />
        <Button type="button" size="icon" variant="ghost" aria-label={`Move model ${i + 1} up`} disabled={disabled || i === 0} onClick={() => move(i, -1)}><ArrowUp size={14} /></Button>
        <Button type="button" size="icon" variant="ghost" aria-label={`Move model ${i + 1} down`} disabled={disabled || i === models.length - 1} onClick={() => move(i, 1)}><ArrowDown size={14} /></Button>
        <Button type="button" size="icon" variant="ghost" aria-label={`Remove model ${i + 1}`} disabled={disabled} onClick={() => onChange(models.filter((_, j) => j !== i))}><X size={14} /></Button>
        <label style={{ marginLeft: "auto" }}>Remaining limit <input aria-label={`Model ${i + 1} remaining usage limit`} type="number" min={0} max={100} required disabled={disabled} style={{ width: "4em" }} value={Number.isNaN(entry.reserve_percent) ? "" : entry.reserve_percent ?? 10} onChange={e => set(i, { reserve_percent: e.target.valueAsNumber })} />%</label>
        <p className="capture-help">{i === 0 ? "Primary model." : "Used when earlier models reach their usage limits."}</p>
      </div>;
    })}
    <div className="capture-controls"><Button type="button" size="sm" variant="outline" disabled={disabled || models.length >= MAX_SCHEDULE_MODELS} onClick={() => onChange([...models, { account: models[models.length - 1].account, model: null, effort: null, speed: null, reserve_percent: 10 }])}><Plus size={14} />Add fallback model</Button></div>
    {models.length >= MAX_SCHEDULE_MODELS && <p className="capture-help">Up to {MAX_SCHEDULE_MODELS} models.</p>}
  </div>;
}
