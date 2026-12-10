import { createContext, useContext } from "react";
import { ArrowUp, Plus, X } from "lucide-react";
import { Button } from "@freddai/ui/components/button";
import { ComposerAgentPicker, assistantColor } from "../../ComposerAgentPicker";
import { levelLabel, selectionLevel, type ModelConfiguration } from "../../model-levels";
import { agentDisplayName, type Account } from "../../types";
import { UsageRing } from "../../UsageRing";
import { useAccountUsageView } from "../../useAccountUsage";
import { MAX_STEP_MODELS } from "../step-models";
import type { StepModel } from "../types";

/** What the model picker needs from the app: the agent accounts, the saved level mapping, and whether the model catalog can be loaded. */
export interface ScoutModelPickerData { accounts: Account[]; modelConfiguration?: ModelConfiguration; native: boolean }
export const ScoutModelPickerContext = createContext<ScoutModelPickerData>({ accounts: [], native: false });

export const BACKUP_HINT = "Backups are used when the model above is under 10% usage left.";

/** "Smart", or the concrete model name with its thinking, for the chip text. */
function levelText(m: StepModel): string {
  const lvl = selectionLevel(m.model);
  if (lvl !== "custom") return levelLabel(lvl);
  const model = m.model ? m.model[0].toUpperCase() + m.model.slice(1) : "Default";
  return m.effort && m.effort !== "default" ? `${model} · ${m.effort}` : model;
}

/** Model list of a `use_skill` step: the first entry is the default, up to 2 more are backups tried when the earlier one's account is low on usage. */
export function ModelListField({ models, defaultLabel, onChange }: { models: StepModel[]; defaultLabel: string; onChange(next: StepModel[]): void }) {
  const { accounts, modelConfiguration, native } = useContext(ScoutModelPickerContext);
  const viewOf = useAccountUsageView();
  const options = accounts.map(a => ({ id: a.id, label: agentDisplayName(a), account: a }));
  const set = (i: number, m: StepModel) => onChange(models.map((x, j) => (j === i ? m : x)));
  const first = accounts[0];
  const addEntry = () => {
    if (!first) return;
    onChange([...models, { agent: first.id, model: "freddai-level:normal", effort: "default" }]);
  };
  const promote = (i: number) => { const next = [...models]; [next[i - 1], next[i]] = [next[i], next[i - 1]]; onChange(next); };

  return (
    <div className="rl-models" data-testid="step-models">
      <span className="rl-field" id="rl-models-label">Model</span>
      {models.length === 0 ? (
        <div className="rl-models-row">
          <span className="rl-muted" data-testid="step-models-default">Default ({defaultLabel}, Normal)</span>
          {first && <Button size="sm" variant="outline" onClick={addEntry}>Choose model</Button>}
        </div>
      ) : (
        <div className="rl-models-row" role="list" aria-labelledby="rl-models-label">
          {models.map((m, i) => {
            const account = accounts.find(a => a.id === m.agent);
            const usage = account ? viewOf(account) : undefined;
            const color = account?.color || assistantColor(account?.provider);
            return (
              <div key={i} role="listitem" className="rl-model-chip" data-testid={`step-model-${i}`} data-exhausted={usage?.exhausted || undefined}>
                <span className="rl-model-rank">{i === 0 ? "1" : `Backup ${i + 1}`}</span>
                {usage && <span title={usage.text}><UsageRing remaining={usage.remaining} color={color} stale={usage.stale} size={16} /></span>}
                {account ? (
                  <ComposerAgentPicker options={options} agent={m.agent} account={account} native={native} modelConfiguration={modelConfiguration}
                    displayLabel={agentDisplayName(account)} value={{ model: m.model, effort: m.effort, speed: m.speed }}
                    onAgentChange={(id, model) => set(i, { agent: id, model, effort: "default" })}
                    onChange={v => set(i, { agent: m.agent, model: v.model, effort: v.effort, ...(v.speed ? { speed: v.speed } : {}) })} />
                ) : <span className="rl-warn" role="alert">Unknown agent {m.agent} · {levelText(m)}</span>}
                {i > 0 && <Button size="icon-sm" variant="ghost" aria-label={`Move model ${i + 1} up`} onClick={() => promote(i)}><ArrowUp size={12} /></Button>}
                <Button size="icon-sm" variant="ghost" aria-label={`Remove model ${i + 1}`} onClick={() => onChange(models.filter((_, j) => j !== i))}><X size={12} /></Button>
              </div>
            );
          })}
          {models.length < MAX_STEP_MODELS && first && <Button size="sm" variant="outline" onClick={addEntry}><Plus size={12} />Add backup</Button>}
        </div>
      )}
      <p className="rl-muted">{BACKUP_HINT}</p>
    </div>
  );
}
