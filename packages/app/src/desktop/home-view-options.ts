import { createHomeViewOption } from "./home-view-store";

export const RECENT_LIMIT_KEY = "freddai.home.recentThreads", RECENT_LIMIT_DEFAULT = 3, RECENT_LIMIT_MAX = 10;
export const clampLimit = (n: unknown): number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= RECENT_LIMIT_MAX ? n : RECENT_LIMIT_DEFAULT;
/** Threads shown per project card. */
export const useRecentLimit = createHomeViewOption<number>(RECENT_LIMIT_KEY, clampLimit).use;

export const SHOW_HIDDEN_KEY = "freddai.home.showHidden";
/** Whether the dashboard lists projects hidden from it. Shared so the titlebar's view-options menu and the dashboard agree. */
export const useShowHiddenProjects = createHomeViewOption<boolean>(SHOW_HIDDEN_KEY, raw => raw === true).use;

/** Home scope: the workspace / project the whole dashboard is filtered to ("" = All). Persisted on its own, not tied to the sidebar's workspace filter. */
const parseScopeId = (raw: unknown): string => typeof raw === "string" ? raw : "";
export const HOME_WORKSPACE_KEY = "freddai.home.workspace", HOME_PROJECT_KEY = "freddai.home.project";
export const useHomeWorkspaceScope = createHomeViewOption<string>(HOME_WORKSPACE_KEY, parseScopeId).use;
export const useHomeProjectScope = createHomeViewOption<string>(HOME_PROJECT_KEY, parseScopeId).use;
