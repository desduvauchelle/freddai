/** Pure helpers for view-cache scopes and keys. Empty ids throw so a missing id can never merge two scopes. */

function need(name: string, value: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`view cache: empty ${name}`);
  return value;
}

export function desktopScope(accountId: string, workspace?: string): string {
  return `desktop:${need("accountId", accountId)}:${workspace ? workspace : "-"}`;
}

export function companionScope(deviceId: string, hostId: string, workspace?: string): string {
  return `companion:${need("deviceId", deviceId)}:${need("hostId", hostId)}:${workspace ? workspace : "-"}`;
}

export const threadKey = (threadId: string): string => `thread:${need("threadId", threadId)}`;
export const listKey = (): string => "list";
export const commanderKey = (scopeId: string): string => `commander:${need("scopeId", scopeId)}`;
export const uiKey = (name: string): string => `ui:${need("name", name)}`;
