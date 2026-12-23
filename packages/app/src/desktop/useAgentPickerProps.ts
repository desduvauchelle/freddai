import { useMemo } from "react";
import { useLatestFn } from "../hooks/use-latest-fn";
import { useStableList } from "./homeTileEqual";
import type { AgentSelection } from "./agent-selection";
import { agentDisplayName, type Account } from "./types";

/**
 * Props for the memoised ComposerAgentPicker that keep one identity across renders: `options` only changes with the accounts' contents,
 * the two handlers have fixed identity and always call the latest `onSelection` (so they never act on stale state).
 */
export function useAgentPickerProps(accounts: readonly Account[], onSelection: (value: AgentSelection) => void) {
  const stableAccounts = useStableList(accounts);
  const options = useMemo(() => stableAccounts.map(a => ({ id: a.id, label: agentDisplayName(a), account: a })), [stableAccounts]);
  const onChange = useLatestFn(onSelection);
  const onAgentChange = useLatestFn((id: string, model: string) => onSelection({ agent: id, model, effort: "default" }));
  return { options, onChange, onAgentChange };
}
