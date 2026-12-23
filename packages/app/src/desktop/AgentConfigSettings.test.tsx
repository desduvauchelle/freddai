import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
const openUrl = vi.fn();
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: (...args: unknown[]) => openUrl(...args) }));
import { AgentConfigSettings, looksSecret, maskValue } from "./AgentConfigSettings";

const accounts = [{ id: "a1", name: "Work", provider: "claude" as const, color: "x", config_home: "/h/.claude-work" }];
const list = (servers: object[]) => ({ servers, scopes: [{ id: "user", label: "User", path: "/h/.claude-work/.claude.json" }], notes: [] });
const server = { name: "gh", scope: "user", type: "stdio", command: "npx", args: ["-y", "gh"], env: { GITHUB_TOKEN: "ghp_secret", MODE: "fast" }, url: "", headers: {}, enabled: null, source: "/x" };
beforeEach(() => { invoke.mockReset(); vi.spyOn(window, "confirm").mockReturnValue(true); });
afterEach(cleanup);

it("flags secret-looking values", () => {
  expect(looksSecret("API_KEY", "x")).toBe(true);
  expect(looksSecret("MODE", "fast")).toBe(false);
  expect(maskValue("X", "sk-abc")).toBe("••••••••");
});
it("lists MCP servers with secrets masked and profile passed through", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  invoke.mockResolvedValue(list([server]));
  render(<AgentConfigSettings native connectionsOnly accounts={accounts} projects={[]} />);
  expect(await screen.findByText("gh")).toBeTruthy();
  expect(screen.getByText("GITHUB_TOKEN=••••••••")).toBeTruthy();
  expect(screen.getByText("MODE=fast")).toBeTruthy();
  expect(screen.queryByText(/ghp_secret/)).toBeNull();
  expect(info).toHaveBeenCalledWith("[agent-config] ok", expect.stringContaining('"serverCount":1'));
  expect(JSON.stringify(info.mock.calls)).not.toContain("ghp_secret");
  info.mockRestore();
  expect(invoke).toHaveBeenCalledWith("agent_config", { request: expect.objectContaining({ op: "mcp_list", provider: "claude", configHome: "/h/.claude-work" }) });
});
it("edits a server and sends the whole form to the backend", async () => {
  invoke.mockResolvedValueOnce(list([server])).mockResolvedValueOnce(list([{ ...server, command: "node" }]));
  render(<AgentConfigSettings native connectionsOnly accounts={accounts} projects={[]} />);
  await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
  const cmd = screen.getByLabelText("Command");
  await userEvent.clear(cmd); await userEvent.type(cmd, "node");
  expect((screen.getByLabelText("Environment value 1") as HTMLInputElement).type).toBe("password");
  await userEvent.click(screen.getByRole("button", { name: "Save server" }));
  await waitFor(() => expect(invoke).toHaveBeenLastCalledWith("agent_config", { request: expect.objectContaining({ op: "mcp_save", originalName: "gh", server: expect.objectContaining({ name: "gh", command: "node", args: ["-y", "gh"], env: { GITHUB_TOKEN: "ghp_secret", MODE: "fast" } }) }) }));
  expect(await screen.findByText(/node -y gh/)).toBeTruthy();
});
it("shows backend validation errors with field paths", async () => {
  invoke.mockResolvedValueOnce(list([])).mockRejectedValueOnce("server.name: required; server.command: required for stdio servers");
  render(<AgentConfigSettings native connectionsOnly accounts={accounts} projects={[]} />);
  await userEvent.click(await screen.findByRole("button", { name: "Add MCP server" }));
  await userEvent.click(screen.getByRole("button", { name: "Save server" }));
  expect((await screen.findByRole("alert")).textContent).toContain("server.command");
});
it("explains the browser preview", () => {
  render(<AgentConfigSettings native={false} accounts={accounts} projects={[]} />);
  expect(screen.getByText("Agent configuration needs the Mac app.")).toBeTruthy();
});

const two = [
  { id: "a1", name: "Work", provider: "claude" as const, color: "x", config_home: "/h/.claude-work" },
  { id: "c1", name: "Codex", provider: "codex" as const, color: "y", config_home: "/h/.codex" },
];
it("never leaves a blank panel when switching from a Claude profile on Hooks to a Codex profile", async () => {
  invoke.mockImplementation(async (_c: string, { request }: { request: { op: string } }) => request.op === "hooks_list" ? { hooks: [], events: [], scopes: [{ id: "user", label: "User", path: "/p" }] } : request.op === "memory_list" ? { files: [] } : request.op === "memory_read" ? { content: "" } : list([server]));
  render(<AgentConfigSettings native accounts={two} projects={[]} />);
  await userEvent.click(await screen.findByRole("tab", { name: "Hooks" }));
  await userEvent.selectOptions(screen.getByLabelText("Account profile"), "c1");
  expect(screen.queryByRole("tab", { name: "Hooks" })).toBeNull();
  expect(screen.getByRole("tab", { name: "Memory" }).getAttribute("aria-selected")).toBe("true");
});
it("Agent config has no MCP editing surface and links to MCP connections", async () => {
  invoke.mockResolvedValue({ hooks: [], events: [], scopes: [{ id: "user", label: "User", path: "/p" }] });
  const open = vi.fn();
  render(<AgentConfigSettings native accounts={accounts} projects={[]} onOpenMcp={open} />);
  expect(screen.queryByRole("tab", { name: "MCP servers" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add MCP server" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "MCP connections" }));
  expect(open).toHaveBeenCalled();
});
it("drops an open edit form when the profile changes so it cannot save into another config", async () => {
  invoke.mockResolvedValue(list([server]));
  render(<AgentConfigSettings native connectionsOnly accounts={two} projects={[]} />);
  await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
  expect(screen.getByLabelText("Command")).toBeTruthy();
  await userEvent.selectOptions(screen.getByLabelText("Account profile"), "c1");
  await screen.findByText("gh");
  expect(screen.queryByLabelText("Command")).toBeNull();
});
it("logs failed calls with inputs and error", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  invoke.mockRejectedValue("boom: bad toml");
  render(<AgentConfigSettings native connectionsOnly accounts={accounts} projects={[]} />);
  await screen.findByRole("alert");
  expect(err).toHaveBeenCalledWith("[agent-config] FAILED", expect.stringContaining("bad toml"));
  expect(err.mock.calls[0][1]).toContain("mcp_list");
});

// ---- MCP sign-in -------------------------------------------------------------------------------
const web = { ...server, name: "livecase", type: "http", command: "", args: [], env: {}, url: "https://www.livecase.com/api/v2/mcp" };
const needsAuth = { state: "needs_auth", message: null };
const connected = { state: "connected", message: null };
const pending = { status: "pending", error: null, url: "https://www.livecase.com/oauth/authorize?x=1" };
/** Routes Tauri commands to fakes; `status` and `loginState` are consumed in order (last one repeats). */
function route(servers: object[], statuses: object[], loginStates: (object | null)[] = []) {
  const calls: { cmd: string; args: unknown }[] = [];
  invoke.mockImplementation(async (cmd: string, args: { request?: { op: string } }) => {
    calls.push({ cmd, args });
    if (cmd === "agent_config") return list(servers);
    if (cmd === "mcp_status") return statuses.length > 1 ? statuses.shift() : statuses[0];
    if (cmd === "mcp_login_state") return loginStates.length > 1 ? loginStates.shift() : loginStates[0];
    return null;
  });
  return calls;
}
it("shows Needs sign-in with a Connect button for a web server, and no chip for stdio", async () => {
  route([server, web], [needsAuth]);
  render(<AgentConfigSettings native connectionsOnly accounts={accounts} projects={[]} />);
  expect(await screen.findByText("Needs sign-in")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith("mcp_status", { account: "a1", name: "livecase", project: null });
  expect(invoke.mock.calls.filter(c => c[0] === "mcp_status")).toHaveLength(1);
});
it("shows Reconnect when connected", async () => {
  route([web], [connected]);
  render(<AgentConfigSettings native connectionsOnly accounts={accounts} projects={[]} />);
  expect(await screen.findByText("Connected")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
});
it("signs in from Connect, offers the link, and flips to Connected when the CLI finishes", async () => {
  const calls = route([web], [needsAuth, connected], [pending, { status: "ready", error: null, url: null }]);
  render(<AgentConfigSettings native connectionsOnly accounts={accounts} projects={[]} />);
  await userEvent.click(await screen.findByRole("button", { name: "Connect" }));
  expect(await screen.findByText("Waiting for you to authorise in the browser…")).toBeTruthy();
  expect(calls.some(c => c.cmd === "mcp_login")).toBe(true);
  openUrl.mockResolvedValue(undefined);
  await userEvent.click(await screen.findByRole("button", { name: "Open link" }, { timeout: 4000 }));
  expect(openUrl).toHaveBeenCalledWith("https://www.livecase.com/oauth/authorize?x=1");
  expect(await screen.findByText("Connected", {}, { timeout: 6000 })).toBeTruthy();
  expect(screen.queryByText("Waiting for you to authorise in the browser…")).toBeNull();
}, 10000);
it("starts sign-in automatically after saving a web server that needs it", async () => {
  const calls = route([], [needsAuth, connected], [{ status: "ready", error: null, url: null }]);
  invoke.mockImplementation(async (cmd: string, args: { request?: { op: string } }) => {
    calls.push({ cmd, args });
    if (cmd === "agent_config") return list(args.request?.op === "mcp_save" ? [web] : []);
    if (cmd === "mcp_status") return needsAuth;
    if (cmd === "mcp_login_state") return pending;
    return null;
  });
  render(<AgentConfigSettings native connectionsOnly accounts={accounts} projects={[]} />);
  await userEvent.click(await screen.findByRole("button", { name: "Add MCP server" }));
  await userEvent.selectOptions(screen.getByLabelText("Server type"), "http");
  await userEvent.type(screen.getByLabelText("Server name"), "livecase");
  await userEvent.type(screen.getByLabelText("URL"), "https://www.livecase.com/api/v2/mcp");
  await userEvent.click(screen.getByRole("button", { name: "Save server" }));
  expect(await screen.findByText("Waiting for you to authorise in the browser…")).toBeTruthy();
  expect(calls.filter(c => c.cmd === "mcp_login")).toHaveLength(1);
  expect(calls.find(c => c.cmd === "mcp_login")?.args).toEqual({ account: "a1", name: "livecase", project: null });
});
it("shows the failure text inline when sign-in fails", async () => {
  route([web], [needsAuth], [{ status: "failed", error: "Sign-in timed out. Try again and complete the browser sign-in.", url: null }]);
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<AgentConfigSettings native connectionsOnly accounts={accounts} projects={[]} />);
  await userEvent.click(await screen.findByRole("button", { name: "Connect" }));
  expect((await screen.findByRole("alert", {}, { timeout: 6000 })).textContent).toContain("Sign-in timed out");
  expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
  expect(err).toHaveBeenCalled();
}, 10000);
it("shows a failed status check as Error with its message", async () => {
  route([web], [{ state: "error", message: "timed out after 20s" }]);
  render(<AgentConfigSettings native connectionsOnly accounts={accounts} projects={[]} />);
  expect(await screen.findByText("Error")).toBeTruthy();
  expect(screen.getByText("timed out after 20s")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
});

it("browses locally, filters by task, clears misses and routes key-based services without saving", async () => {
  invoke.mockResolvedValue(list([]));
  const onAccounts = vi.fn();
  render(<AgentConfigSettings native connectionsOnly accounts={two} projects={[]} onAccounts={onAccounts} />);
  const search = await screen.findByRole("searchbox");
  expect(screen.getAllByRole("button", { name: /^Connect / })).toHaveLength(8);
  expect(screen.getAllByText("No sign-in")).toHaveLength(3);
  await userEvent.type(search, "ISSUES");
  expect(screen.getAllByRole("button", { name: /^Connect / })).toHaveLength(2);
  await userEvent.type(search, " xyz");
  await userEvent.click(screen.getByText("Clear search"));
  await userEvent.type(search, "Slack");
  expect(screen.getByText(/Composio API key/)).toBeTruthy();
  await userEvent.click(screen.getByText("Open connected accounts"));
  expect(onAccounts).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("blocks duplicate aliases, disabled endpoints and case-insensitive name conflicts", async () => {
  route([{ ...web, name: "work", enabled: false, url: "https://MCP.NOTION.com:443/mcp/#test" }, { ...server, name: "LINEAR" }], [connected]);
  render(<AgentConfigSettings native connectionsOnly accounts={accounts} projects={[]} />);
  expect(await screen.findByText("Disabled · user")).toBeTruthy();
  expect(screen.getByText("Name in use")).toBeTruthy();
  expect(screen.queryByLabelText("Connect Notion")).toBeNull();
  expect(screen.queryByLabelText("Connect Linear")).toBeNull();
});

it("adds a public endpoint only to the selected Codex profile without starting login", async () => {
  invoke.mockImplementation(async (cmd, { request }) => {
    if (cmd === "mcp_status") return { state: "not_applicable" };
    return list(request?.server ? [server, { ...web, ...request.server }] : [server]);
  });
  render(<AgentConfigSettings native connectionsOnly accounts={two} projects={[]} />);
  await userEvent.selectOptions(screen.getByLabelText("Account profile"), "c1");
  await userEvent.click(await screen.findByLabelText("Connect Microsoft Learn"));
  expect(await screen.findByText("Added · No sign-in")).toBeTruthy();
  expect(screen.getByText("gh")).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith("agent_config", { request: {
    op: "mcp_save", provider: "codex", accountId: "c1", configHome: "/h/.codex", project: null,
    scope: "user", originalName: null, server: { type: "http", name: "microsoft-learn", url: "https://learn.microsoft.com/api/mcp", catalog: true },
  } });
  expect(invoke.mock.calls.some(([cmd]) => cmd === "mcp_login")).toBe(false);
});

it("saves a project endpoint, cancels OAuth and allows retry without a second save", async () => {
  let cancelled = false;
  invoke.mockImplementation(async (cmd, { request }) => {
    if (cmd === "agent_config") {
      const result = list(request.server ? [{ ...web, ...request.server, scope: request.scope }] : []);
      if (request.project) result.scopes.push({ id: "project", label: "Project", path: "/p/.mcp.json" });
      return result;
    }
    if (cmd === "mcp_status") return needsAuth;
    if (cmd === "mcp_login_cancel") cancelled = true;
    if (cmd === "mcp_login_state") return cancelled ? { status: "cancelled" } : pending;
  });
  render(<AgentConfigSettings native connectionsOnly accounts={accounts} projects={[{ id: "p", path: "/p", name: "Demo", color: "", policy: "inherit", account: null, last: null }]} />);
  await userEvent.selectOptions(screen.getByLabelText("Config project"), "p");
  await userEvent.click(await screen.findByLabelText("Connect Notion"));
  expect(await screen.findByText("Added · project")).toBeTruthy();
  await userEvent.click(await screen.findByText("Cancel"));
  expect(invoke).toHaveBeenCalledWith("mcp_login_cancel", { account: "a1", name: "notion" });
  expect(await screen.findByText(/Sign-in cancelled/, {}, { timeout: 5000 })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Connect" }));
  expect(invoke).toHaveBeenCalledWith("mcp_login", { account: "a1", name: "notion", project: "/p" });
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "mcp_login")).toHaveLength(2);
  expect(invoke.mock.calls.filter(([, args]) => args.request?.op === "mcp_save")).toHaveLength(1);
}, 9000);

it("keeps search results and existing servers when catalog save fails", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  invoke.mockResolvedValueOnce(list([server])).mockRejectedValueOnce("server: alias already uses this endpoint");
  render(<AgentConfigSettings native connectionsOnly accounts={accounts} projects={[]} />);
  await userEvent.type(await screen.findByRole("searchbox"), "stripe");
  await userEvent.click(screen.getByLabelText("Connect Stripe"));
  expect((await screen.findByRole("alert")).textContent).toContain("alias already");
  expect(screen.getByText("gh")).toBeTruthy();
  expect(screen.getAllByRole("button", { name: /^Connect / })).toHaveLength(1);
  expect(invoke).toHaveBeenCalledTimes(2);
});
