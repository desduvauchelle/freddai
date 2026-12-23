/** Display helpers for assistant/model labels, shared by desktop, mobile web and the native iOS label push so they cannot drift. */

const squash = (text: string) => text.replace(/\s+/g, '').toLowerCase();
/** True when an account name adds nothing next to the provider's display name ("Ollama" account on Ollama). */
export const sameAsProvider = (accountName: string, providerDisplayName: string) => squash(accountName) === squash(providerDisplayName);

/** Providers whose threads have no Smart/Normal/Fast levels: they only ever run a concrete model. */
export const hasNoLevels = (provider?: string | null) => provider === 'ollama';

/** Short display form of a model id: drops a leading `<host>/<org>/` registry prefix and a `-GGUF` suffix on the name part; keeps the tag. The full id belongs in tooltips and accessibility labels. */
export function displayModelName(id: string): string {
  const trimmed = id.trim();
  const parts = trimmed.split('/');
  const last = parts[parts.length - 1];
  const rest = parts.length >= 3 ? last : trimmed;
  const colon = rest.indexOf(':');
  const name = colon < 0 ? rest : rest.slice(0, colon), tag = colon < 0 ? '' : rest.slice(colon);
  return name.replace(/-GGUF$/i, '') + tag;
}

/** The model part of the label for a provider without levels. A hand-picked model wins; a level alias shows the model the host actually dispatched once a turn has run; before that, `fallback` (today's text). */
export function noLevelModelLabel(selectedModel: string, isLevelAlias: boolean, dispatchedModel: string | null | undefined, fallback: string): string {
  if (!isLevelAlias && selectedModel) return displayModelName(selectedModel);
  return dispatchedModel ? displayModelName(dispatchedModel) : fallback;
}
