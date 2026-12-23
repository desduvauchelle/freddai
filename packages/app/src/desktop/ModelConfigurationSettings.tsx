import { useEffect, useId, useRef, useState } from 'react';
import { effortLabel } from './agent-selection';
import { levelMapping, levels, levelLabel, type ModelConfiguration } from './model-levels';
import { providerName, agentDisplayName } from './types';
import { addAccount, maxRouteAccounts, moveAccount, removeAccount, routeFor, routeProblems, routingLevelLabel, routingLevels, serializeTaskRouting, taskCategories, type TaskCategory, type TaskRoute, type TaskRouting, type TaskRoutingLevel } from './task-routing';
import './model-configuration.css';

import { useModelCatalog } from './useModelCatalog';
import type { Model } from './agent-selection';

/** The account works, but its plan has no model of this family: say what it has and what to do. */
const missingFamily = (family: string, models: Model[]) => `No ${family} model on this account's plan (it has: ${models.map(m => m.model).join(', ')}). Pick one of these with Custom, or use another account.`;
function AccountResolution({ account, mapping, loadModels }: { account: RoutingAccount; mapping: { family: string; effort: string }; loadModels?: (id: string) => Promise<Model[]> }) {
  const { models, error, loaded } = useModelCatalog({ enabled: true, native: true, provider: account.provider, accountId: account.id, loadModels: loadModels && (() => loadModels(account.id)) });
  const row = models.find(m => m.resolvedFamilies?.includes(mapping.family.trim().toLowerCase()));
  const supported = row && (mapping.effort === 'default' || row.supportedReasoningEfforts?.some(e => e.reasoningEffort === mapping.effort));
  return <small className="task-preferences-help">{account.name} · {error || (supported ? `Uses ${row.model}` : !loaded ? 'Checking models…' : !models.length ? 'This account lists no models right now. Reopen Settings to check again.' : row ? `${row.model} does not support ${mapping.effort} thinking. Choose another thinking level.` : missingFamily(mapping.family, models))}</small>;
}

type RoutingAccount = { disabled?: boolean; id: string; name: string; provider: string };
export function ModelConfigurationSettings({ loadModels, configuration = {}, providers = [], disabled = false, onSave, taskRouting, accounts = [], onSaveTaskRouting, multiAgentRouting = true }: {
  loadModels?: (id: string) => Promise<Model[]>;
  configuration?: ModelConfiguration; providers?: string[]; disabled?: boolean; onSave: (configuration: ModelConfiguration) => Promise<void>;
  /** Stored `preferences.task_routing`. The Task preferences block renders only when `onSaveTaskRouting` is given. */
  taskRouting?: TaskRouting; accounts?: RoutingAccount[]; onSaveTaskRouting?: (routing: TaskRouting) => Promise<void>;
  /** False when the paired Mac predates several agents per task (capability `task_routing` < 2): one agent per row, legacy payload. */
  multiAgentRouting?: boolean;
}) {
  const [draft, setDraft] = useState<ModelConfiguration | null>(null);
  const [saving, setSaving] = useState(false), [error, setError] = useState(''), [saved, setSaved] = useState(false);
  const value = draft ?? configuration;
  const allProviders = [...new Set(['codex', 'claude', ...providers, ...Object.keys(configuration)])];
  const valid = allProviders.every(p => levels.every(l => /^[a-z0-9._/-]*$/i.test(levelMapping(p, l, value).family.trim())));
  return <section className="model-configuration" aria-label="Model configuration">
    <p>Choose what Smart, Normal, and Fast mean for each agent provider. These settings are shared by your Mac and companions, and apply to conversations, Master Chief, routines, summaries, and other AI work. Custom overrides apply only to the selected session.</p>
    <div className="model-configuration-scroll"><table><caption>Provider model mappings</caption><thead><tr><th scope="col">Provider</th>{levels.map(l => <th scope="col" key={l}>{levelLabel(l)}</th>)}</tr></thead><tbody>
      {allProviders.map(provider => <tr key={provider}><th scope="row">{providerName(provider)}</th>{levels.map(level => {
        const mapping = levelMapping(provider, level, value);
        const update = (patch: Partial<typeof mapping>) => { setDraft(old => ({ ...(old ?? configuration), [provider]: { ...(old ?? configuration)[provider], [level]: { ...mapping, ...patch } } })); setSaved(false); };
        return <td key={level}><label>Model family or ID<input aria-label={`${providerName(provider)} ${levelLabel(level)} model`} value={mapping.family} placeholder="Provider default" maxLength={120} disabled={disabled || saving} onChange={e => update({ family: e.target.value })}/></label>
          {mapping.family && provider === 'codex' ? (accounts.some(a => !a.disabled && a.provider === provider) ? accounts.filter(a => !a.disabled && a.provider === provider).map(a => <AccountResolution key={a.id} account={a} mapping={mapping} loadModels={loadModels}/>) : <small>No configured account</small>) : <small>{mapping.family ? `Requests ${mapping.family}${provider === 'claude' ? ' · the provider picks the exact version' : ''}` : 'No configured model ID'}</small>}
          <label>Reasoning effort<select aria-label={`${providerName(provider)} ${levelLabel(level)} reasoning effort`} disabled={disabled || saving || !['codex','claude'].includes(provider)} value={mapping.effort} onChange={e => update({ effort: e.target.value })}>{['default','low','medium','high','xhigh','max', ...(provider === 'claude' ? ['ultracode'] : [])].map(e => <option value={e} key={e}>{e === 'default' ? 'Provider default' : effortLabel(e)}</option>)}</select></label>
        </td>;
      })}</tr>)}
    </tbody></table></div>
    <p>Family names such as Astra, Sol, and Luna follow the latest available release. An exact model ID pins that model. Leave a mapping empty to use that provider’s default.</p>
    <button type="button" disabled={disabled || saving || !draft || !valid} onClick={async () => {
      setSaving(true); setError('');
      const next = Object.fromEntries(allProviders.map(p => [p, Object.fromEntries(levels.map(l => { const m = levelMapping(p,l,value); return [l, { ...m, family: m.family.trim().toLowerCase() }]; }))]));
      try { await onSave(next); setDraft(null); setSaved(true); } catch(e) { setError(String(e)); } finally { setSaving(false); }
    }}>{saving ? 'Saving…' : 'Save model configuration'}</button>
    {saved && <p role="status">Model configuration saved for all devices.</p>}{error && <p role="alert">{error}</p>}
    {onSaveTaskRouting && <TaskPreferences routing={taskRouting} accounts={accounts} disabled={disabled} onSave={onSaveTaskRouting} multiAgent={multiAgentRouting}/>}
  </section>;
}

const autoHelp = ['Fast: one small, fully specified change.', 'Normal: one or two concrete asks. This is the usual case, and the choice when unsure.', 'Smart: several linked asks, design work, an unknown cause, security or data migrations.'];

function TaskPreferences({ routing, accounts, disabled, onSave, multiAgent = true }: { routing?: TaskRouting; accounts: RoutingAccount[]; disabled: boolean; onSave: (routing: TaskRouting) => Promise<void>; multiAgent?: boolean }) {
  const [draft, setDraft] = useState<Partial<Record<TaskCategory, TaskRoute>> | null>(null);
  const [saving, setSaving] = useState(false), [error, setError] = useState(''), [saved, setSaved] = useState(''), [focusKey, setFocusKey] = useState('');
  const headingId = useId(), autoId = useId();
  const root = useRef<HTMLDivElement>(null);
  const current = (id: TaskCategory) => { const r = draft?.[id] ?? routeFor(routing, id); return multiAgent ? r : { ...r, accounts: id === 'chief' ? [] : r.accounts.slice(0, 1) }; };
  const rows = taskCategories.map(c => ({ ...c, route: current(c.id) }));
  const known = accounts.map(a => a.id);
  const update = (id: TaskCategory, route: TaskRoute, focus = '') => { setDraft(old => ({ ...(old ?? {}), [id]: route })); setSaved(''); setError(''); setFocusKey(focus); };
  useEffect(() => { if (focusKey) { const el = root.current?.querySelector<HTMLElement>(`[data-focus-key="${focusKey}"]:not(:disabled)`) ?? root.current?.querySelector<HTMLElement>(`[data-focus-key="${focusKey.replace(/:(up|down)$/, m => m === ':up' ? ':down' : ':up')}"]:not(:disabled)`); el?.focus(); } }, [focusKey, draft]);
  const save = async () => {
    setSaving(true); setError('');
    const all = Object.fromEntries(taskCategories.map(c => [c.id, current(c.id)]));
    const removed = taskCategories.reduce((n, c) => n + current(c.id).accounts.filter(a => !known.includes(a)).length, 0);
    const next = serializeTaskRouting(all, { knownAccountIds: known, legacy: !multiAgent });
    try { await onSave(next); setDraft(null); setSaved('Task preferences saved for all devices.' + (removed ? ` Removed ${removed} agent${removed === 1 ? '' : 's'} that no longer ${removed === 1 ? 'exists' : 'exist'}.` : '')); }
    catch (e) { setDraft(null); setError(e instanceof Error ? e.message : String(e)); }
    finally { setSaving(false); }
  };
  const name = (id: string) => { const a = accounts.find(x => x.id === id); return a ? agentDisplayName(a as Parameters<typeof agentDisplayName>[0]) : 'Unavailable agent'; };
  return <div className="task-preferences" role="group" aria-label="Task preferences" ref={root}>
    <h3 id={headingId} className="task-preferences-heading">Task preferences</h3>
    <p>When Freddai starts a task for you, it sorts it into one of these kinds. Choose which agents may handle each kind, in order of preference, and how hard Freddai should treat it.</p>
    <div className="task-preferences-auto" role="group" aria-labelledby={autoId}>
      <strong id={autoId}>How Auto difficulty works</strong>
      <small className="task-preferences-help">The agent that starts the task, usually Master Chief, rates it before handing it over:</small>
      <ul className="task-preferences-help">{autoHelp.map(t => <li key={t}>{t}</li>)}</ul>
      <small className="task-preferences-help">That rating selects the Smart, Normal or Fast model and reasoning effort set in the table above for the agent doing the work. A project that pins an exact model keeps that model. Picking Smart, Normal or Fast here instead of Auto applies it to every task of that kind. For Master Chief and project managers, Thread setting keeps the model each thread already uses.</small>
    </div>
    {!multiAgent && <p role="note" className="task-preferences-warning">Update Freddai on your Mac to choose several agents per task.</p>}
    <div className="model-configuration-scroll"><table aria-labelledby={headingId}><thead><tr><th scope="col">Task</th><th scope="col">Agent</th><th scope="col">Difficulty</th></tr></thead><tbody>
      {rows.map(({ id, label, help, route }) => {
        const busy = disabled || saving;
        const free = accounts.filter(a => !a.disabled && !route.accounts.includes(a.id));
        const labelId = `${autoId}-${id}`;
        const { problems, allUnavailable } = routeProblems(route, accounts);
        const clause = (p: (typeof problems)[number]) => `${name(p.id)} ${p.kind === 'disabled' ? 'is disabled' : 'no longer exists'}`;
        const warning = problems.length === 0 ? '' : allUnavailable
          ? `No working agent: ${problems.map(clause).join(', ')}. Tasks of this kind will use your Coding or Everything else agents until you fix this.`
          : problems.map(p => `${clause(p)} and will be skipped.`).join(' ');
        return <tr key={id}><th scope="row">{label}{problems.length > 0 && <> <span className="task-route-badge" role="note" aria-label={`${label}: needs attention`} aria-describedby={`${labelId}-warning`} data-testid={`task-route-warning-${id}`}>Needs attention</span></>}{help && <small className="task-preferences-help">{help}</small>}{warning && <small id={`${labelId}-warning`} className="task-preferences-warning" style={{ display: 'block' }}>{warning}</small>}</th>
          <td>{!multiAgent ? (id === 'chief' ? <span aria-label="No agent choice" className="task-preferences-muted">—</span> : (() => {
            const cur = route.accounts[0] ?? null, missing = cur !== null && !known.includes(cur);
            return <label>Agent<select aria-label={`${label} agent`} aria-invalid={missing || undefined} disabled={busy} value={cur ?? ''} onChange={e => update(id, { ...route, accounts: e.target.value ? [e.target.value] : [] })}>
              <option value="">Project default</option>
              {missing && <option value={cur!}>Unavailable agent</option>}
              {accounts.filter(a => !a.disabled || cur === a.id).map(a => <option disabled={a.disabled} value={a.id} key={a.id}>{agentDisplayName(a as Parameters<typeof agentDisplayName>[0])}{a.disabled ? " (disabled)" : ""}</option>)}
            </select>{missing && <span role="alert" className="task-preferences-warning">Agent no longer exists; tasks use the project default</span>}</label>;
          })()) : <div className="task-agents" role="group" aria-labelledby={labelId}>
            <span id={labelId} className="task-agents-label">Agent</span>
            {route.accounts.length > 0 && <ol className="task-agents-list">{route.accounts.map((aid, i) => {
              const missing = !known.includes(aid), n = name(aid);
              return <li key={aid} className={missing ? 'task-agents-missing' : undefined}><span className="task-agents-pos" aria-hidden="true">{i + 1}</span><span className="task-agents-name">{n}{accounts.some(a => a.id === aid && a.disabled) && " (disabled)"}</span>
                <span className="task-agents-actions">
                  {route.accounts.length > 1 && <><button type="button" data-focus-key={`${id}:${aid}:up`} aria-label={`Move ${n} up for ${label} tasks`} disabled={busy || i === 0} onClick={() => update(id, moveAccount(route, aid, -1), `${id}:${aid}:up`)}>↑</button>
                  <button type="button" data-focus-key={`${id}:${aid}:down`} aria-label={`Move ${n} down for ${label} tasks`} disabled={busy || i === route.accounts.length - 1} onClick={() => update(id, moveAccount(route, aid, 1), `${id}:${aid}:down`)}>↓</button></>}
                  <button type="button" aria-label={`Remove ${n} from ${label} tasks`} disabled={busy} onClick={() => update(id, removeAccount(route, aid))}>Remove</button>
                </span>{missing && <span role="alert" className="task-preferences-warning">Agent no longer exists; it is removed when you save</span>}</li>;
            })}</ol>}
            {free.length > 0 && route.accounts.length < maxRouteAccounts && <select aria-label={`Add an agent for ${label} tasks`} disabled={busy} value="" onChange={e => { if (e.target.value) update(id, addAccount(route, e.target.value)); }}>
              <option value="">{route.accounts.length ? 'Add an agent…' : id === 'chief' ? 'Each thread’s own agent' : 'Project default'}</option>
              {free.map(a => <option value={a.id} key={a.id}>{agentDisplayName(a as Parameters<typeof agentDisplayName>[0])}{a.disabled ? " (disabled)" : ""}</option>)}
            </select>}
            {route.accounts.length > 1 && <small className="task-preferences-help">Freddai uses the first one unless it is running low, or another has usage that would go unused before it resets.</small>}
          </div>}</td>
          <td><label>Difficulty<select aria-label={`${label} difficulty`} disabled={busy} value={route.level} onChange={e => update(id, { ...route, level: e.target.value as TaskRoutingLevel })}>
            {routingLevels.map(l => <option value={l} key={l}>{routingLevelLabel(l, id)}</option>)}
          </select></label></td></tr>;
      })}
    </tbody></table></div>
    <button type="button" disabled={disabled || saving || !draft} onClick={save}>{saving ? 'Saving…' : 'Save task preferences'}</button>
    {saved && <p role="status">{saved}</p>}{error && <p role="alert">Could not save task preferences: {error}</p>}
  </div>;
}
