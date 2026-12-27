import { FULL_ACCESS_ON_HOLD } from '../permission-picks';
import { hasNoLevels, noLevelModelLabel } from '@freddai/shared/agent/model-display';
import { assistantColor } from '../desktop/ComposerAgentPicker';
import { providerName } from '../desktop/types';
import { levelLabel, levelMapping, levelName, levels, levelValue, selectionLevel, type Level, type ModelConfiguration } from "../desktop/model-levels";
import { agentDisplayName, type PermissionMode } from '../desktop/types';
import { advancedModelChoices, agentRowName, assistantSelection, effortChoices, effortLabel, hasModelCatalog, levelSelection, modelSelection, speedChoices, type AgentSelection, type Model } from '../desktop/agent-selection';
import { productUsageCards } from './product-usage';
import type { CompanionProductUsage, CompanionProject } from './companion';
import { formatProjectName } from '../projectName';
import type { NativeFile, PickerOption } from './native-shell';

/** Pure helpers behind the iPhone "new thread" home and the agent/model pills. */

const LAST_PROJECT_KEY = 'freddai.companion.lastProject';
export const savedLastProject = (): string => { try { return localStorage.getItem(LAST_PROJECT_KEY) || ''; } catch { return ''; } };
export const saveLastProject = (id: string) => { try { if (id) localStorage.setItem(LAST_PROJECT_KEY, id); } catch { /* Last-used project is a convenience only. */ } };

const LAST_ASSISTANT_KEY = 'freddai.companion.lastAssistant';
/** The coding agent last used for a project's new threads; callers must validate it against the project's current assistants. */
export const savedLastAssistant = (project: string): string => { try { return project ? localStorage.getItem(`${LAST_ASSISTANT_KEY}.${project}`) || '' : ''; } catch { return ''; } };
export const saveLastAssistant = (project: string, assistant?: string) => { try { if (project && assistant) localStorage.setItem(`${LAST_ASSISTANT_KEY}.${project}`, assistant); } catch { /* Last-used agent is a convenience only. */ } };
/** Persisted last-used agent for a project, or '' when it is unset or no longer offered. */
export const lastAssistantFor = (project?: CompanionProject): string => {
  const id = project ? savedLastAssistant(project.id) : '';
  return id && project?.assistants?.some(a => a.id === id) ? id : '';
};

const CONTROLS_KEY = 'freddai.companion.controls';
/** Model/effort last used per `new:<project>:<assistant>:<provider>` key. */
export const savedControls = (): Record<string, AgentSelection> => {
  try {
    const raw = JSON.parse(localStorage.getItem(CONTROLS_KEY) || '{}');
    return Object.fromEntries(Object.entries(raw as Record<string, AgentSelection>).filter(([k, v]) => k.startsWith('new:') && typeof v?.model === 'string' && typeof v?.effort === 'string'));
  } catch { return {}; }
};
export const saveControls = (controls: Record<string, { selection: AgentSelection }>) => {
  try {
    const next = Object.fromEntries(Object.entries(controls).filter(([k]) => k.startsWith('new:')).map(([k, v]) => [k, { model: v.selection.model, effort: v.selection.effort, ...(v.selection.speed === 'fast' ? { speed: 'fast' } : {}) }]));
    localStorage.setItem(CONTROLS_KEY, JSON.stringify(next));
  } catch { /* Last-used model is a convenience only. */ }
};

/** First of the preferred project ids that can start threads, else the first startable project. */
export function pickNewProject(projects: CompanionProject[], ...preferred: string[]): string {
  return preferred.find(id => !!id && projects.some(p => p.id === id && p.canStart)) ?? projects.find(p => p.canStart)?.id ?? '';
}

export const assistantLabel = (assistant: { name: string; provider: string }) => agentDisplayName(assistant);
export const projectOptions = (projects: CompanionProject[], uppercase?: boolean): PickerOption[] =>
  projects.map(p => ({ id: p.id, label: formatProjectName(p.name, uppercase), detail: p.canStart ? undefined : 'Not ready on your Mac', disabled: !p.canStart }));
/** Usage comes from the paired Mac snapshot, never a local provider login. */
export const assistantUsageViews = (products: CompanionProductUsage[] = []) => new Map(productUsageCards(products).map(card => [card.id, {
  remaining: card.remaining, stale: card.stale,
  text: card.summary, columns: card.columns,
  isError: !!card.status, exhausted: card.exhausted,
}]));
export const PERMISSION_OPTIONS: PickerOption[] = [{ id: 'ask', label: 'Ask for approval' }, { id: 'bypass', label: 'Full access' }];
/** `held`: Full access is chosen but the thread's agent cannot give it now (see `permission-picks`). */
export const permissionLabel = (mode: PermissionMode, held = false) => (mode === 'bypass' ? (held ? FULL_ACCESS_ON_HOLD : 'Full access') : 'Ask for approval');
export const supportsPermissions = (provider?: string) => provider === 'codex' || provider === 'claude' || provider === 'antigravity';

/** Presets show their level; custom selections show effort. */
export function modelPillLabel(provider: string | undefined, selection: AgentSelection, _models: Model[], dispatchedModel?: string | null): string {
  // A provider without levels never says "Custom": it names the model (hand-picked, or what the host dispatched for a level alias).
  if (hasNoLevels(provider)) return noLevelModelLabel(selection.model, selectionLevel(selection.model) !== 'custom', dispatchedModel, 'Choose model');
  if (selectionLevel(selection.model) !== 'custom') return levelName(selection.model);
  return `${selection.effort && selection.effort !== 'default' ? effortLabel(selection.effort) : 'Default'}${selection.speed === 'fast' ? ' · Fast' : ''}`;
}

/** The label of the picker's own button: a hand-picked model is named, so a tap on another model always shows. */
export function pickerLabel(provider: string | undefined, selection: AgentSelection, models: Model[], dispatchedModel?: string | null): string {
  const label = modelPillLabel(provider, selection, models, dispatchedModel);
  if (hasNoLevels(provider) || selectionLevel(selection.model) !== 'custom') return label;
  return `${advancedModelChoices(provider, models).find(m => m.value === selection.model)?.label ?? selection.model} · ${label}`;
}

/** Client-side mirror of the native limits so the web layer never uploads what the native alert would have refused. */
export const MAX_FILES = 20, MAX_FILE_BYTES = 25 * 1024 * 1024, MAX_TOTAL_BYTES = 100 * 1024 * 1024;
export function attachmentLimitError(files: Pick<NativeFile, 'bytes'>[]): string {
  return files.length > MAX_FILES || files.some(f => f.bytes > MAX_FILE_BYTES) || files.reduce((sum, f) => sum + f.bytes, 0) > MAX_TOTAL_BYTES
    ? 'Attach at most 20 files, 25 MB per file and 100 MB per message.' : '';
}
