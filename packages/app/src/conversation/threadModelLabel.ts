import { agentDisplayName } from '../desktop/types';
import type { Model } from '../desktop/agent-selection';
import { modelPillLabel } from '../mobile/native-home';
import { assistantColor } from '../desktop/ComposerAgentPicker';

/** The label split the way the composer pill draws it: assistant and account in their colour, then the model level. */
export type ThreadModelParts = { assistant: string; level: string; color: string };

/**
 * The assistant and model a thread runs on, named exactly as the composer pill names them ("Claude · RS Luc · Smart").
 * `undefined` means unknown: the thread carries no options, or neither a provider nor an account. Nothing is borrowed from another thread.
 * Custom selections expose effort only.
 */
export function threadModelLabel(
  thread: { accountId?: string | null; provider?: string | null; options?: { model?: string | null; effort?: string | null; speed?: string | null } | null },
  accounts: readonly { id: string; name: string; provider: string; color?: string }[],
  models: readonly Model[] = [],
): string | undefined {
  const parts = threadModelParts(thread, accounts, models);
  return parts && `${parts.assistant} · ${parts.level}`;
}

/** Same as threadModelLabel but split, with the account's colour (provider colour when the account has none), exactly as the composer pill resolves it. */
export function threadModelParts(
  thread: { accountId?: string | null; provider?: string | null; options?: { model?: string | null; effort?: string | null; speed?: string | null } | null },
  accounts: readonly { id: string; name: string; provider: string; color?: string }[],
  models: readonly Model[] = [],
): ThreadModelParts | undefined {
  const { options } = thread;
  if (!options) return undefined;
  const account = thread.accountId ? accounts.find(a => a.id === thread.accountId) : undefined;
  const provider = account?.provider ?? thread.provider ?? undefined;
  if (!provider) return undefined;
  const who = agentDisplayName(account ?? { provider, name: '' });
  return { assistant: who, color: account?.color || assistantColor(provider), level: modelPillLabel(provider, { model: options.model ?? '', effort: options.effort || 'default', speed: options.speed === 'fast' ? 'fast' : undefined }, [...models]) };
}
