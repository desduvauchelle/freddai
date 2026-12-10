import type { ScoutSettings } from "./types";

export const OPENROUTER_KEY_MISSING = "This model needs an OpenRouter account. Add one in Freddai's Accounts.";
export const OLLAMA_MISSING = "This model needs a local Ollama account. Add one in Freddai's Accounts.";

export type ScoutModelChoice<A> = { account: A | undefined; model?: string } | { error: string };

/**
 * Which agent account and model run Scout's own agent threads (bucket suggestions, triage).
 * OpenRouter model set → the openrouter account, no fallback; else local Ollama model set → the ollama account; else the default account.
 * `account` is undefined only when there is no account at all (the caller reports that).
 */
export function pickScoutModel<A extends { provider: string }>(settings: ScoutSettings | undefined, accounts: readonly A[] | undefined): ScoutModelChoice<A> {
  const openrouter = settings?.openrouterModel?.trim();
  if (openrouter) {
    const account = accounts?.find(a => a.provider === "openrouter");
    return account ? { account, model: openrouter } : { error: OPENROUTER_KEY_MISSING };
  }
  const local = settings?.suggestionModel?.trim();
  if (local) {
    const account = accounts?.find(a => a.provider === "ollama");
    return account ? { account, model: local } : { error: OLLAMA_MISSING };
  }
  return { account: accounts?.[0] };
}
