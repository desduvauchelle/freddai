/** Which chief a view or hook talks to: the global Master Chief, or one project's manager. */
export type ChiefScope =
  | { kind: "commander" }
  | { kind: "manager"; projectId: string; projectName: string; projectColor?: string };

export const COMMANDER_SCOPE: ChiefScope = { kind: "commander" };

/** The managed project's id, or undefined for the global Master Chief (so API calls omit `project`). */
export const scopeProjectId = (scope: ChiefScope): string | undefined => scope.kind === "manager" ? scope.projectId : undefined;
