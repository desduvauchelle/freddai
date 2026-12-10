import { createContext, useContext } from "react";
import type { ManagerAvatarChoice } from "@freddai/shared/agent/types";

/** The manager avatar for the conversation below it, so the agent's activity indicator shows the chosen character instead of the default one. Null outside a manager's chat. */
export type ManagerAvatarInfo = { avatar?: ManagerAvatarChoice | null; name: string; color?: string | null };
export const ManagerAvatarContext = createContext<ManagerAvatarInfo | null>(null);
export const useManagerAvatarInfo = () => useContext(ManagerAvatarContext);
