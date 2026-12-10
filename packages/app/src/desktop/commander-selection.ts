import type { AgentSelection } from "./agent-selection";

/** Master Chief's own remembered pick (localStorage `freddai.commander-agent-selection`). Never shared with ordinary threads. */
export type CommanderSelection = AgentSelection & { account: string };
export const COMMANDER_SELECTION_KEY = "freddai.commander-agent-selection";
export const emptyCommanderSelection: CommanderSelection = { account: "", model: "", effort: "default" };

/** The stored Commander pick when its agent still exists; null means first use (or a removed agent), so the caller falls back to the shared defaults. */
export function storedCommanderSelection(stored: CommanderSelection | undefined, accounts: { id: string }[]): CommanderSelection | null {
  return stored?.account && accounts.some(a => a.id === stored.account) ? stored : null;
}
