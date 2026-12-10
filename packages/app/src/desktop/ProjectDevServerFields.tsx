import { Input } from "@freddai/ui/components/input";
import type { DevServerConfig, Project } from "./types";

/** Form strings for the project's dev server; `port` stays text so partial input is not lost. */
export type DevServerDraft = { command: string; port: string; path: string; cwd: string };
export type DevServerField = keyof DevServerDraft;

export const devServerDraft = (config: DevServerConfig | null | undefined): DevServerDraft => ({
  command: config?.command ?? "", port: config?.port ? String(config.port) : "", path: config?.path ?? "", cwd: config?.cwd ?? "",
});

/** Client-side check: command and port together or neither (neither clears the server). */
export function parseDevServerDraft(draft: DevServerDraft): { value: DevServerConfig | null } | { field: DevServerField; message: string } {
  const command = draft.command.trim(), port = draft.port.trim(), path = draft.path.trim(), cwd = draft.cwd.trim();
  if (!command && !port) return { value: null };
  if (!command) return { field: "command", message: "Start command is required when a port is set." };
  if (!port) return { field: "port", message: "Port is required when a start command is set." };
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) return { field: "port", message: "Port must be a whole number from 1024 to 65535." };
  if (path && !path.startsWith("/")) return { field: "path", message: "Start page must begin with /, for example /app." };
  return { value: { command, port: n, path: path || null, cwd: cwd || null } };
}

export class DevServerFieldError extends Error {
  constructor(readonly field: DevServerField, message: string) { super(message); this.name = "DevServerFieldError"; }
}

/** Saves the project with the parsed dev server and resolves with the backend's saved project; throws `DevServerFieldError` before any request when the draft is invalid. */
export async function saveProjectWithDevServer(invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>, project: Project, draft: DevServerDraft) {
  const parsed = parseDevServerDraft(draft);
  if ("field" in parsed) throw new DevServerFieldError(parsed.field, parsed.message);
  const { move_warnings: _moveWarnings, ...sendable } = project; // response-only field, never echoed back to the backend
  return invoke("save_project", { project: { ...sendable, dev_server: parsed.value } });
}

export function ProjectDevServerFields({ draft, onChange, error, disabled }: {
  draft: DevServerDraft; onChange: (draft: DevServerDraft) => void; error?: { field: DevServerField; message: string } | null; disabled?: boolean;
}) {
  const set = (field: DevServerField) => (e: { target: { value: string } }) => onChange({ ...draft, [field]: e.target.value });
  const invalid = (field: DevServerField) => error?.field === field || undefined;
  return <fieldset className="project-dev-server" disabled={disabled}>
    <h3>Dev server</h3>
    <label>
      Start command
      <Input value={draft.command} placeholder="pnpm dev" aria-invalid={invalid("command")} onChange={set("command")} />
    </label>
    <label>
      Port
      <Input type="number" inputMode="numeric" min={1024} max={65535} value={draft.port} placeholder="5173" aria-invalid={invalid("port")} onChange={set("port")} />
    </label>
    <label>
      Start page
      <Input value={draft.path} placeholder="/" aria-invalid={invalid("path")} onChange={set("path")} />
    </label>
    <label>
      Working folder
      <Input value={draft.cwd} placeholder="Project folder" aria-invalid={invalid("cwd")} onChange={set("cwd")} />
    </label>
    {error && <p role="alert" className="inline-error">{error.message}</p>}
    <p className="capture-help">Freddai keeps this server running across threads so preview links work. Agents can also fill this in when they share a preview.</p>
  </fieldset>;
}
