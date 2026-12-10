/**
 * The one way Scout reaches host commands that are not already behind a typed client (mail, archived mail, bucket skills, skills list).
 * It goes through the shared agent transport (native IPC in the desktop window). Host errors reach the caller with their own text; nothing falls back.
 */
import { invoke } from "@freddai/shared/agent/transport";

export function scoutInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(command, args);
}
