import { isLevel, levelChoices, levelMapping, levelValue, selectionLevel, type Level, type ModelConfiguration } from "./model-levels";
export type AgentSelection = { model: string; effort: string; speed?: string; agent?: string };
export type ServiceTier = { id: string; name: string; description?: string };
export type Model = { resolvedFamilies?: string[]; callLevels?: Partial<Record<Level, string>>; model: string; displayName: string; isDefault?: boolean; supportedReasoningEfforts: { reasoningEffort: string }[]; serviceTiers?: ServiceTier[] };
/** Providers whose models are read from the Mac; Claude uses fixed aliases, the others offer levels only. */
export const hasModelCatalog = (provider?: string) => ['codex', 'ollama', 'antigravity', 'openrouter'].includes(provider || '');
/** Providers that run the Claude binary; only these can stop one sub-agent (mirrors crates/core provider_capabilities). */
export const supportsSubagentStop = (provider?: string) => provider === "claude" || provider === "ollama" || provider === "openrouter";
export const defaultSelection: AgentSelection = { model: "", effort: "default" };
export function effortChoices(provider: string, model: string, models: Model[]): string[] {
  if (isLevel(model)) return [];
  if (provider === "claude") return ["low", "medium", "high", "xhigh", "max", "ultracode"];
  if (provider !== "codex") return [];
  const selected = models.find(m => model ? m.model === model : m.isDefault);
  return selected ? selected.supportedReasoningEfforts.map(e => e.reasoningEffort) : ["low", "medium", "high", "xhigh"];
}

export const effortLabel = (effort: string) => (effort === "ultracode" ? "Ultracode (Extra high + workflows)" : effort === "xhigh" ? "Extra high" : effort[0].toUpperCase() + effort.slice(1));
/** Model choices shown for a provider: the catalog when loaded, else Claude's aliases. Shared by the desktop and iPhone pickers. */
export function advancedModelChoices(provider: string | undefined, models: Model[]): { value: string; label: string }[] {
  const aliases = provider === "claude" ? ["fable", "opus", "sonnet", "haiku"] : [];
  return models.length ? models.map(m => ({ value: m.model, label: m.displayName || m.model })) : aliases.map(value => ({ value, label: value[0].toUpperCase() + value.slice(1) }));
}

export function modelChoices(provider: string | undefined, models: Model[]) {
  return [...levelChoices(provider), ...advancedModelChoices(provider, models)];
}

export type SpeedChoice = { value: string; label: string; description?: string };
/** Speed options for a concrete model (resolve presets to their family first). Wire value "fast" maps to Claude `--fast-mode on` or the Codex `priority` service tier. Empty when the model has no fast option. */
export function speedChoices(provider: string, model: string, models: Model[]): SpeedChoice[] {
  if (isLevel(model)) return [];
  if (provider === "claude") return /opus|fable/.test(model) ? [{ value: "fast", label: "Fast mode", description: "Opus and Fable only · higher cost" }] : [];
  if (provider !== "codex") return [];
  const selected = models.find(m => (model ? m.model === model : m.isDefault));
  const tier = selected?.serviceTiers?.find(t => t.id === "priority");
  return tier ? [{ value: "fast", label: tier.name === "Fast" || !tier.name ? "Fast mode" : tier.name, description: tier.description }] : [];
}
export const speedLabel = (speed?: string | null) => (speed === "fast" ? "Fast mode" : "Standard");

type OrderableAssistant = { id: string; label: string; account?: { provider?: string }; provider?: string };
const assistantProvider = (option: OrderableAssistant) => option.account?.provider || option.provider || '';
/** Provider groups in the order the picker lists them. */
export const assistantGroups = (options: OrderableAssistant[]) => [...new Set(options.map(assistantProvider))].sort();
/** Assistants of one provider group, sorted by label (the picker's order). */
export const assistantsInGroup = <T extends OrderableAssistant>(options: T[], group: string): T[] => options.filter(o => assistantProvider(o) === group).sort((a, b) => a.label.localeCompare(b.label));
/** Flat assistant order exactly as the picker modal shows it. Shared by the picker and the keyboard shortcut. */
export const orderedAssistants = <T extends OrderableAssistant>(options: T[]): T[] => assistantGroups(options).flatMap(group => assistantsInGroup(options, group));
/** Next/previous assistant id, wrapping around; null with fewer than 2 assistants. */
export function stepAssistant(ids: string[], current: string, direction: 'next' | 'previous'): string | null {
  if (ids.length < 2) return null;
  const index = ids.indexOf(current);
  if (index < 0) return ids[direction === 'next' ? 0 : ids.length - 1];
  return ids[(index + (direction === 'next' ? 1 : ids.length - 1)) % ids.length];
}
/** The level model value an assistant switch carries over (custom models reset to Normal). */
export function assistantSwitchModel(provider: string | undefined, model: string): string {
  const level = selectionLevel(model);
  return levelValue(provider, level === 'custom' ? 'normal' : level);
}
/** The selection a level pick produces: preset model, default effort, speed kept only when the level's model supports it. */
export function levelSelection(value: AgentSelection, provider: string | undefined, level: Level, models: Model[] = [], configuration?: ModelConfiguration): AgentSelection {
  const prov = provider || '';
  const family = levelMapping(prov, level, configuration).family;
  return { ...value, model: levelValue(provider, level), effort: 'default', speed: speedChoices(prov, family, models).length ? value.speed : undefined };
}
/** The selection a concrete model pick produces: thinking and speed are kept only when that model supports them. */
export function modelSelection(value: AgentSelection, provider: string | undefined, model: string, models: Model[] = []): AgentSelection {
  const prov = provider || '';
  return { ...value, model, effort: effortChoices(prov, model, models).includes(value.effort) ? value.effort : 'default', speed: speedChoices(prov, model, models).length ? value.speed : undefined };
}
/** The selection an assistant switch produces: the level carries over, thinking and speed start fresh. */
export const assistantSelection = (agent: string, provider: string | undefined, model: string): AgentSelection => ({ agent, model: assistantSwitchModel(provider, model), effort: 'default' });
/**
 * Whether a send must tell the host that this model was picked by the owner. Master Chief and project managers can have a fixed level in Settings
 * (`task_routing.chief`), which the host applies over the thread's own options; only a flagged pick wins over it.
 */
export const pickOverridesChiefLevel = (isChief: boolean, pick: AgentSelection | undefined): boolean => isChief && !!pick?.model.trim();
/** What a chief thread runs on while nothing is picked: the fixed level from Settings, else the thread's own options. */
export const chiefDefaultSelection = (isChief: boolean, level: string | undefined | null, own: AgentSelection): AgentSelection =>
  isChief && level && level !== 'auto' ? { ...own, model: `freddai-level:${level}`, effort: 'default', speed: undefined } : own;

/** The name shown in a picker row under its provider's heading: "Claude · Personal" is "Personal" there. Spoken labels keep the full name. */
export const agentRowName = (label: string) => label.replace(/^[^·]+ · (?=\S)/, '');
