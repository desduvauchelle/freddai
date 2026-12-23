import { memo, useState } from 'react';
import { Bot, ChevronDown, Check, CircleAlert, Code2, Terminal } from 'lucide-react';
import { Badge } from '@freddai/ui/components/badge';
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogTrigger } from '@freddai/ui/components/dialog';
import { hasNoLevels, noLevelModelLabel } from '@freddai/shared/agent/model-display';
import { shortcuts } from './shortcuts';
import { isLevel, levelLabel, levelMapping, levels, selectionLevel, type Level, type ModelConfiguration } from './model-levels';
import { advancedModelChoices, assistantGroups, assistantsInGroup, assistantSwitchModel, levelSelection, effortChoices, effortLabel, speedChoices, speedLabel, type AgentSelection, type Model } from './agent-selection';
import { providerName, type Account } from './types';
import './composer-agent-picker.css';
import { useAccountUsageView } from './useAccountUsage';
import { UsageRing } from './UsageRing';
import { useMediaQuery } from './useMediaQuery';
import { useModelCatalog } from './useModelCatalog';

export const assistantColor = (provider?: string) => provider === 'claude' ? '#d99573' : provider === 'codex' ? '#59b99a' : '#9a91df';
export type AssistantOption = { id: string; label: string; account?: Account; provider?: string; color?: string; usage?: { remaining: number | null; stale: boolean; text: string; isError: boolean; exhausted?: boolean } };

const cap = (text: string) => text ? text[0].toUpperCase() + text.slice(1) : text;
const shortProvider = (provider?: string) => provider === 'claude' ? 'Claude' : providerName(provider || '');
type Step = 'assistants' | 'difficulty' | 'model' | 'thinking' | 'speed';

/** A modal keeps the picker clear of clipped toolbars and mobile keyboards. Wide: assistant + level columns; Custom flips the level column to models and adds a thinking column. Narrow: one tap-only step at a time. */
function ComposerAgentPickerImpl({ options, agent, onAgentChange, account, provider = account?.provider, native, value, onChange, disabled = false, loadModels, displayLabel, modelConfiguration, shortcutHints = false, dispatchedModel, inCall = false, missing = false, accountDisabled = false, leadingIcon = false, auto }: {
  /** The thread's connection was removed and no replacement is chosen yet: warn, and ask for a connection. */
  /** The model the host actually dispatched on this thread's latest turn; names a level-alias selection on a provider without levels. */
  dispatchedModel?: string | null;
  inCall?: boolean; missing?: boolean; accountDisabled?: boolean; displayLabel?: string; options: AssistantOption[]; agent: string; onAgentChange: (id: string, model: string) => void;
  account?: Account; provider?: string; native: boolean; value: AgentSelection;
  onChange: (value: AgentSelection) => void; disabled?: boolean; loadModels?: () => Promise<Model[]>; modelConfiguration?: ModelConfiguration; shortcutHints?: boolean;
  /** Show a Bot glyph before the label when there is no usage ring (the dashboard titlebar). */
  leadingIcon?: boolean;
  /** The agent shown was chosen automatically (usage-based) and the user has not touched the picker: marks it "Auto" and explains why on hover. */
  auto?: { reason: string };
}) {
  const [open, setOpen] = useState(false), [step, setStep] = useState<Step>('assistants');
  const [column, setColumn] = useState<'levels' | 'models'>('levels');
  const wide = useMediaQuery('(min-width: 720px)');
  const viewOf = useAccountUsageView();
  const { models, error: catalogError } = useModelCatalog({ enabled: open, native, provider, accountId: account?.id, loadModels });
  const selected = options.find(option => option.id === agent);
  const groups = assistantGroups(options);
  const color = selected?.account?.color || selected?.color || assistantColor(provider);
  const selectedUsage = selected?.account ? viewOf(selected.account) : undefined;
  const triggerUsage = selectedUsage && (selectedUsage.remaining !== null || selectedUsage.isError) ? selectedUsage : undefined;
  const prov = provider || '';
  const choices = advancedModelChoices(provider, models);
  const preset = isLevel(value.model) || !value.model;
  const presetLevel: Level = selectionLevel(value.model) === 'custom' ? 'normal' : selectionLevel(value.model) as Level;
  const modelLabel = (id: string) => choices.find(c => c.value === id)?.label || cap(id);
  const mapping = (level: Level) => levelMapping(prov, level, modelConfiguration);
  // The catalog is loaded and has no model of the level's family: this level cannot start on this account.
  const familyMissing = (level: Level) => { const family = mapping(level).family.trim().toLowerCase(); return provider === 'codex' && !!family && models.some(m => m.resolvedFamilies) && !models.some(m => m.resolvedFamilies?.includes(family)); };
  const subtitle = (level: Level) => { const m = mapping(level); if (familyMissing(level)) return `No ${cap(m.family)} on this account · use Custom`; return `${m.family ? cap(m.family) : 'Provider default'}${m.effort !== 'default' ? ` · ${effortLabel(m.effort)}` : ''}`; };
  const concreteEfforts = (model: string) => effortChoices(prov, model, models);
  const family = preset ? mapping(presetLevel).family : value.model;
  const efforts = concreteEfforts(family);
  const activeEffort = preset ? mapping(presetLevel).effort : value.effort;
  const concreteSpeeds = (model: string) => speedChoices(prov, model, models);
  const speeds = concreteSpeeds(family);
  const fast = value.speed === 'fast';
  const summary = `${shortProvider(provider)} · ${preset ? levelLabel(presetLevel) + ' · ' : ''}${activeEffort === 'default' ? 'Default' : effortLabel(activeEffort)} thinking${fast ? ` · ${speedLabel('fast')}` : ''}`;
  const dispatched = hasNoLevels(provider) ? (preset ? dispatchedModel || '' : value.model) : '';
  const triggerLevel = hasNoLevels(provider) ? noLevelModelLabel(value.model, preset, dispatchedModel, "Choose model") : `${preset ? levelLabel(presetLevel) : `${modelLabel(value.model)} · ${value.effort === 'default' ? 'Default' : effortLabel(value.effort)}`}${fast ? ' · Fast' : ''}`;
  const keepSpeed = (model: string) => concreteSpeeds(model).length ? value.speed : undefined;

  const pickAssistant = (id: string) => { if (id !== agent) onAgentChange(id, assistantSwitchModel(provider, value.model)); };
  const pickPreset = (level: Level) => onChange(levelSelection(value, provider, level, models, modelConfiguration));
  const pickModel = (id: string) => onChange({ ...value, model: id, effort: concreteEfforts(id).includes(value.effort) ? value.effort : 'default', speed: keepSpeed(id) });
  const pickSpeed = (speed?: string) => onChange({ ...value, speed });
  const pickEffort = (effort: string) => {
    if (preset) { if (effort !== activeEffort) onChange({ ...value, model: family, effort }); } else onChange({ ...value, effort });
  };

  const assistantList = <>{groups.map(group => <section key={group} aria-label={providerName(group) || 'Defaults'}>
    <h3>{group ? providerName(group) : 'Automatic'}</h3>
    {assistantsInGroup(options, group).map(option => {
      const view = option.account ? viewOf(option.account) : undefined;
      const usage = view ?? option.usage;
      // No usage data yet (and no error): show nothing extra rather than an empty or fake ring.
      const showUsage = !!usage && (usage.remaining !== null || usage.isError);
      const rowColor = option.account?.color || option.color || assistantColor(group);
      return <button type="button" key={option.id} aria-label={usage?.exhausted ? `${option.label}, usage limit reached` : option.label} title={[usage?.exhausted ? 'Usage limit reached' : '', view?.detail].filter(Boolean).join('\n') || undefined} aria-description={view && !view.isError ? view.ariaText : undefined} data-exhausted={usage?.exhausted || undefined} aria-pressed={option.id === agent} disabled={disabled} onClick={() => { pickAssistant(option.id); if (!wide) setStep('difficulty'); }}>
        {showUsage && usage && <UsageRing remaining={usage.remaining} color={rowColor} stale={usage.stale} size={28}>{option.account?.provider === 'codex' ? <Code2 size={14}/> : option.account ? <Terminal size={14}/> : null}</UsageRing>}
        <span className="composer-agent-label"><strong style={{ color: rowColor }}>{option.label}</strong>{showUsage && usage && (view?.rows.length && !view.isError
          ? view.rows.map(r => <small key={r.key} className="composer-agent-usage">{r.label && <em>{r.label} </em>}{r.text}</small>)
          : <small className={usage.isError ? 'is-error composer-agent-usage' : 'composer-agent-usage'}>{usage.text}</small>)}</span>{option.id === agent && <Check size={16}/>}
      </button>;
    })}
  </section>)}</>;
  const presetButton = (level: Level, pressed: boolean, onClick: () => void) => <button type="button" key={level} aria-label={levelLabel(level)} aria-pressed={pressed} disabled={disabled || !provider} onClick={onClick}>
    <span className="composer-agent-label"><strong>{levelLabel(level)}</strong><small>{subtitle(level)}</small></span>
  </button>;
  const effortButtons = (current: string, locked: boolean, onPick: (effort: string) => void) => efforts.length
    ? <div className="composer-agent-efforts">{['default', ...efforts].map(effort => <button type="button" key={effort} aria-pressed={current === effort} disabled={disabled || locked} onClick={() => onPick(effort)}>
      <span className="composer-agent-label"><strong>{effort === 'default' ? 'Default' : effortLabel(effort)}</strong></span></button>)}</div>
    : <p className="composer-agent-muted">Not configurable for {providerName(prov)}</p>;
  const speedButtons = (onPick: (speed?: string) => void) => <div className="composer-agent-efforts">
    <button type="button" aria-pressed={!fast} disabled={disabled} onClick={() => onPick(undefined)}><span className="composer-agent-label"><strong>Standard</strong></span></button>
    {speeds.map(s => <button type="button" key={s.value} aria-pressed={value.speed === s.value} disabled={disabled} onClick={() => onPick(s.value)}>
      <span className="composer-agent-label"><strong>{s.label}</strong>{s.description && <small>{s.description}</small>}</span></button>)}</div>;
  const modelButtons = (pressedId: string | undefined, onPick: (id: string) => void) => choices.map(c => <button type="button" key={c.value} aria-pressed={pressedId === c.value} disabled={disabled} onClick={() => onPick(c.value)}>
    <span className="composer-agent-label"><strong>{c.label}</strong></span></button>);

  const customPath = step === 'model' || step === 'thinking' || step === 'speed';
  const hasThinking = !!concreteEfforts(preset ? choices[0]?.value || '' : value.model).length;
  const hasSpeed = preset ? choices.some(c => concreteSpeeds(c.value).length) : !!concreteSpeeds(value.model).length;
  const total = customPath ? 3 + (hasThinking ? 1 : 0) + (hasSpeed ? 1 : 0) : 2;
  const titles: Record<Step, string> = { assistants: 'Choose assistant', difficulty: 'Choose difficulty', model: 'Choose model', thinking: 'Choose thinking', speed: 'Choose speed' };
  const stepNumber = { assistants: 1, difficulty: 2, model: 3, thinking: 4, speed: hasThinking ? 5 : 4 }[step];
  const customizing = wide && column === 'models' && !!choices.length;
  const columnCount = (options.length ? 1 : 0) + 1 + (customizing ? 1 : 0);
  const wideTitle = customizing ? 'Choose assistant, model and thinking' : 'Choose assistant and level';
  const description = wide ? `${selected?.label || 'Automatic'} · ${customizing ? 'Pick a model, then its thinking.' : 'Pick a level, or choose Custom.'}`
    : step === 'assistants' ? 'Step 1 of 2 · Choose a connection, then its difficulty.' : `Step ${stepNumber} of ${total} · ${selected?.label || 'Automatic'}`;
  const back = (to: Step, label: string) => <button type="button" onClick={() => setStep(to)}>{label}</button>;

  const narrowBody = step === 'assistants' ? assistantList : step === 'difficulty' ? <>
    {back('assistants', '← Back to assistants')}
    <div role="group" aria-label="Difficulty">
      {levels.map(level => presetButton(level, preset && presetLevel === level, () => { pickPreset(level); setOpen(false); }))}
      {!!choices.length && <button type="button" aria-pressed={!preset} disabled={disabled || !provider} onClick={() => setStep('model')}><span className="composer-agent-label"><strong>Custom</strong><small>Pick a model and thinking</small></span></button>}
    </div></> : step === 'model' ? <>
    {back('difficulty', '← Back')}
    <div role="group" aria-label="Model">{modelButtons(preset ? undefined : value.model, id => { pickModel(id); if (concreteEfforts(id).length) setStep('thinking'); else if (concreteSpeeds(id).length) setStep('speed'); else setOpen(false); })}</div></> : step === 'thinking' ? <>
    {back('model', '← Back')}
    {effortButtons(activeEffort, false, effort => { pickEffort(effort); if (concreteSpeeds(family).length) setStep('speed'); else setOpen(false); })}</> : <>
    {back(hasThinking ? 'thinking' : 'model', '← Back')}
    <div role="group" aria-label="Speed">{speedButtons(speed => { pickSpeed(speed); setOpen(false); })}</div></>;

  const keycap = (id: string) => <kbd>{shortcuts.find(s => s.id === id)?.keys.replace(/ /g, '')}</kbd>;
  const hint = shortcutHints && <p className="composer-agent-hint" data-testid="composer-agent-shortcuts">
    <span>{keycap('level-smarter')}{keycap('level-faster')}difficulty</span><span>{keycap('assistant-previous')}{keycap('assistant-next')}assistant</span></p>;

  return <Dialog open={open} onOpenChange={next => { setOpen(next); if (next) { setStep(inCall ? 'model' : !wide && options.length ? 'assistants' : 'difficulty'); setColumn(inCall || !preset ? 'models' : 'levels'); } }}>
    <DialogTrigger asChild>{missing
      ? <button type="button" className="composer-agent-trigger" data-warning="true" aria-label={accountDisabled ? "Account disabled. Choose a connection to continue." : "Connection removed. Choose a connection to continue."} title={accountDisabled ? "Account disabled. Choose a connection to continue." : "Connection removed. Choose a connection to continue."} disabled={disabled}>
        <CircleAlert size={14} aria-hidden="true"/><span className="composer-agent-trigger-label"><strong>Choose connection</strong></span><ChevronDown size={12}/>
      </button>
      : <button type="button" className="composer-agent-trigger" aria-label="Assistant and difficulty" title={[auto ? `Auto: ${auto.reason}` : '', dispatched].filter(Boolean).join('\n') || undefined} aria-description={dispatched || undefined} disabled={disabled}>
      {triggerUsage && <UsageRing remaining={triggerUsage.remaining} color={color} stale={triggerUsage.stale} size={16}/>}
      {!triggerUsage && leadingIcon && <Bot size={16} aria-hidden="true" className="composer-agent-trigger-icon"/>}
      <span className="composer-agent-trigger-label"><strong style={{ color }}>{displayLabel || selected?.label || 'Automatic'}</strong>{" "}<span className="composer-agent-trigger-level">· {triggerLevel}</span></span>{auto && <Badge variant="secondary" className="composer-agent-auto" data-testid="composer-agent-auto">Auto</Badge>}<ChevronDown size={12}/>
    </button>}</DialogTrigger>
    <DialogContent className={`composer-agent-modal${wide ? ' is-wide' : ''}`} data-columns={wide ? columnCount : undefined}>
      <DialogTitle>{provider === "ollama" ? "Choose assistant and model" : wide ? wideTitle : titles[step]}</DialogTitle>
      <DialogDescription>{provider === "ollama" ? "Models installed on the host computer" : description}</DialogDescription>
      {provider === "ollama" ? <div className="composer-agent-menu">{assistantList}<h2>Model</h2>{modelButtons(value.model, id => { pickModel(id); setOpen(false); })}{!choices.length && <p role="status">{catalogError || "No models loaded. Check Ollama on the host and reopen the picker."}</p>}</div> : wide ? <>
        <div className="composer-agent-columns" data-columns={columnCount}>
          {!!options.length && <div className="composer-agent-menu composer-agent-column" role="group" aria-label="Assistant"><h2>Assistant</h2>{assistantList}</div>}
          {customizing ? <div className="composer-agent-menu composer-agent-column" role="group" aria-label="Model">
            <button type="button" className="composer-agent-back" onClick={() => setColumn('levels')}>← Levels</button>
            <h2>Model</h2>{modelButtons(preset ? undefined : value.model, pickModel)}
          </div> : <div className="composer-agent-menu composer-agent-column" role="group" aria-label="Difficulty"><h2>Level</h2>
            {levels.map(level => presetButton(level, preset && presetLevel === level, () => pickPreset(level)))}
            {!!choices.length && <button type="button" aria-pressed={!preset} disabled={disabled || !provider} onClick={() => setColumn('models')}><span className="composer-agent-label"><strong>Custom</strong><small>Pick a model and thinking</small></span></button>}
          </div>}
          {customizing && <div className="composer-agent-menu composer-agent-column" role="group" aria-label="Thinking"><h2>Thinking</h2>{effortButtons(activeEffort, preset && !family, pickEffort)}
            {!!speeds.length && <div role="group" aria-label="Speed"><h2>Speed</h2>{speedButtons(pickSpeed)}</div>}</div>}
        </div>
        <div className="composer-agent-footer"><span data-testid="composer-agent-summary">{summary}</span><button type="button" className="composer-agent-done" onClick={() => setOpen(false)}>Done</button></div>
      </> : <div className="composer-agent-menu">{narrowBody}</div>}
      {hint}
    </DialogContent>
  </Dialog>;
}

/** Memoised: callers pass stable `options` / `onChange` / `onAgentChange`, so a snapshot push that changes none of the picker's inputs does not re-render it. */
export const ComposerAgentPicker = memo(ComposerAgentPickerImpl);
