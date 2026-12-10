import { invoke as nativeInvoke } from "@tauri-apps/api/core";

export type AgentInvoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
let transport: AgentInvoke = nativeInvoke;
/** Configured once by a companion entry point; desktop windows retain native IPC. */
export function configureAgentTransport(next: AgentInvoke) { transport = next; }
export const invoke: AgentInvoke = (command, args) => args === undefined ? transport(command) : transport(command, args);
