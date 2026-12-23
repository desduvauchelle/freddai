import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AccountSetup } from "./AccountSetup";
import { empty, type Database } from "./types";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
afterEach(cleanup);
beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (command: string) => command === "auth_check" ? { state: "valid" } : command === "detect_agents" ? [{ provider: "codex", path: "/fixture/codex" }] : command === "detect_existing_sign_ins" ? [] : null);
});
const database = (): Database => ({ ...empty, host_update_pending: true,
  accounts: [{ id: "a", name: "Work", provider: "codex", color: "blue" }],
  sessions: [{ id: "s", account: "a", project: "p", title: "Active", status: "running", updated: 1, provider_id: "saved", messages: [], pending: null, error: null }],
});
const ok = (extra: Record<string, unknown> = {}) => async (command: string) => {
  if (command in extra) { const v = extra[command]; if (v instanceof Error) throw v; return v; }
  return command === "auth_check" ? { state: "valid" } : command === "detect_agents" ? [{ provider: "codex", path: "/fixture/codex" }] : command === "detect_existing_sign_ins" ? [] : null;
};
async function renderSetup() {
  render(<AccountSetup db={database()} native onRefresh={vi.fn().mockResolvedValue(undefined)} />);
  await screen.findByRole("button", { name: "Edit name and color" });
}
async function openEdit() {
  await renderSetup();
  await userEvent.click(screen.getByRole("button", { name: "Edit name and color" }));
  return screen.findByRole("dialog");
}
it("shows inline row actions and no actions menu, per-agent cards or Add account buttons", async () => {
  await renderSetup();
  expect(screen.queryByRole("button", { name: /^Actions for / })).toBeNull();
  expect(screen.getByRole("button", { name: /^Connection status for Work: You're signed in\. Click to check the connection\./ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Check connection/ })).toBeNull();
  expect(screen.queryByText("Check connection")).toBeNull();
  expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
  expect(screen.getByRole("button", { name: "Sign in again" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Edit name and color" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Remove connection Work" })).toBeTruthy();
  expect(screen.queryByText("Setup details")).toBeNull();
  expect(screen.queryByRole("button", { name: /^Add .* account$/ })).toBeNull();
  expect(screen.queryByRole("heading", { name: "Codex" })).toBeNull();
  // The summary row (Scan again, Add connection) sits above the list.
  const add = screen.getByRole("button", { name: "Add connection" });
  const list = screen.getByRole("list", { name: "Accounts, in display order" });
  expect(add.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
it("allows renaming through the pencil modal while a host update and active work are pending", async () => {
  const dialog = await openEdit();
  expect(within(dialog).getByRole("heading", { name: "Edit name and color" })).toBeTruthy();
  fireEvent.change(within(dialog).getByLabelText("Connection name"), { target: { value: "New work name" } });
  await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("rename_account", { account: "a", name: "New work name" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});
it("closes the edit modal with Escape or Cancel without saving", async () => {
  await openEdit();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await userEvent.click(screen.getByRole("button", { name: "Edit name and color" }));
  await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(invoke.mock.calls.some(([c]) => c === "rename_account" || c === "recolor_account")).toBe(false);
});
it("shows the real error in the edit modal when saving fails", async () => {
  invoke.mockImplementation(ok({ rename_account: new Error("Name already used") }));
  const dialog = await openEdit();
  fireEvent.change(within(dialog).getByLabelText("Connection name"), { target: { value: "Dup" } });
  await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
  expect((await within(dialog).findByText("Name already used")).getAttribute("role")).toBe("alert");
});
it("recolors a connection without renaming it", async () => {
  const dialog = await openEdit();
  const hex = within(dialog).getByLabelText("Connection color", { selector: "input" });
  fireEvent.change(hex, { target: { value: "#3b82f6" } });
  fireEvent.blur(hex);
  await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("recolor_account", { account: "a", color: "#3b82f6" }));
  expect(invoke.mock.calls.some(([c]) => c === "rename_account")).toBe(false);
});
it("renaming alone does not recolor", async () => {
  const dialog = await openEdit();
  fireEvent.change(within(dialog).getByLabelText("Connection name"), { target: { value: "Other" } });
  await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("rename_account", { account: "a", name: "Other" }));
  expect(invoke.mock.calls.some(([c]) => c === "recolor_account")).toBe(false);
});
it("asks for confirmation before removing, and does not stop work until confirmed", async () => {
  await renderSetup();
  await userEvent.click(screen.getByRole("button", { name: "Remove connection Work" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText(/Remove Work from Freddai\?/)).toBeTruthy();
  expect(invoke.mock.calls.some(([c]) => c === "stop" || c === "remove_account")).toBe(false);
  await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(invoke.mock.calls.some(([c]) => c === "remove_account")).toBe(false);
  await userEvent.click(screen.getByRole("button", { name: "Remove connection Work" }));
  await userEvent.click(await screen.findByRole("button", { name: "Stop work and remove connection" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("remove_account", { account: "a" }));
});
it("signed-in status icon is green and shows its tooltip on hover", async () => {
  await renderSetup();
  const icon = await screen.findByRole("button", { name: /^Connection status for Work/ });
  await waitFor(() => expect(icon.className).toContain("is-ready"));
  await userEvent.hover(icon);
  expect((await screen.findAllByText("You're signed in. Click to check the connection.")).length).toBeGreaterThan(0);
});
it("a window focus event or visibility change does not trigger any scan or connection check", async () => {
  await renderSetup();
  await screen.findByText("Signed in");
  invoke.mockClear();
  act(() => { window.dispatchEvent(new Event("focus")); document.dispatchEvent(new Event("visibilitychange")); });
  await new Promise(r => setTimeout(r, 50));
  expect(invoke.mock.calls.filter(c => ["auth_check", "detect_agents", "detect_existing_sign_ins"].includes(String(c[0])))).toEqual([]);
});
it("clicking the status icon runs auth_check for that account and reports the result in the row", async () => {
  await renderSetup();
  invoke.mockClear();
  await userEvent.click(screen.getByRole("button", { name: /^Connection status for Work/ }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("auth_check", { account: "a" }));
  expect(await screen.findByText(/Signed in · checked just now/)).toBeTruthy();
});

async function openAdd(setupInvoke?: (command: string) => Promise<unknown>, db: Database = { ...empty }, onRefresh = vi.fn().mockResolvedValue(undefined)) {
  if (setupInvoke) invoke.mockImplementation(setupInvoke);
  render(<AccountSetup db={db} native onRefresh={onRefresh} />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("detect_existing_sign_ins"));
  await userEvent.click(screen.getByRole("button", { name: "Add connection" }));
  return screen.findByRole("dialog");
}
const claudeInstalled = (extra: Record<string, unknown> = {}) => ok({ detect_agents: [{ provider: "claude", path: "/fixture/claude" }, { provider: "copilot", path: "/fixture/copilot" }], detect_existing_sign_ins: [{ provider: "claude", signed_in: true, error: null }, { provider: "copilot", signed_in: true, error: null }], ...extra });

it("Add connection lists every agent type with its installed state", async () => {
  const dialog = await openAdd(claudeInstalled());
  const group = within(dialog).getByRole("radiogroup", { name: "Agent type" });
  for (const n of ["Codex", "Claude Code", "Antigravity CLI", "Grok", "Ollama", "OpenCode", "Cursor CLI", "Copilot CLI"]) expect(within(group).getByRole("radio", { name: new RegExp(n) })).toBeTruthy();
  await waitFor(() => expect(within(group).getByRole("radio", { name: /Claude Code/ }).textContent).toContain("Installed"));
  expect(within(group).getByRole("radio", { name: /Codex/ }).textContent).toContain("Not installed");
});
it("connects the current Claude CLI sign-in with the chosen name and color, without copying it", async () => {
  const onRefresh = vi.fn().mockResolvedValue(undefined);
  const dialog = await openAdd(claudeInstalled(), { ...empty }, onRefresh);
  await waitFor(() => expect(within(dialog).getByRole("radio", { name: /Claude Code/ }).textContent).toContain("Installed"));
  await userEvent.click(within(dialog).getByRole("radio", { name: /Claude Code/ }));
  fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: "Personal" } });
  const hex = within(dialog).getByLabelText("Connection color", { selector: "input" });
  fireEvent.change(hex, { target: { value: "#3b82f6" } }); fireEvent.blur(hex);
  await userEvent.click(within(dialog).getByRole("button", { name: "Launch connection" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("connect_existing", { provider: "claude", name: "Personal", color: "#3b82f6" }));
  expect(invoke.mock.calls.some(([c]) => c === "login" || c === "add_account")).toBe(false);
  await waitFor(() => expect(onRefresh).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});
it("adds a separate Claude account with the default name, opens a fresh sign-in, waits, then closes when signed in", async () => {
  const dialog = await openAdd(claudeInstalled({ add_account: { id: "fresh", provider: "claude" } }));
  await waitFor(() => expect(within(dialog).getByRole("radio", { name: /Claude Code/ }).textContent).toContain("Installed"));
  await userEvent.click(within(dialog).getByRole("radio", { name: /Claude Code/ }));
  await userEvent.click(within(dialog).getByRole("radio", { name: /Separate login/ }));
  expect((within(dialog).getByLabelText(/^Name/) as HTMLInputElement).value).toBe("Claude Code 1");
  fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: "Work" } });
  await userEvent.click(within(dialog).getByRole("button", { name: "Launch connection" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("login", { account: "fresh" }));
  expect(invoke).toHaveBeenCalledWith("add_account", { provider: "claude", name: "Work", color: "#b59ae9" });
  expect(await within(dialog).findByText("Waiting for sign-in in the terminal…")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 4000 });
  expect(invoke.mock.calls.some(([c]) => c === "save_claude_login")).toBe(false);
});
it("cancelling the wait stops the sign-in and removes the half-created connection", async () => {
  invoke.mockImplementation(claudeInstalled({ add_account: { id: "fresh", provider: "claude" }, auth_check: { state: "expired" } }));
  const dialog = await openAdd();
  await waitFor(() => expect(within(dialog).getByRole("radio", { name: /Claude Code/ }).textContent).toContain("Installed"));
  await userEvent.click(within(dialog).getByRole("radio", { name: /Claude Code/ }));
  await userEvent.click(within(dialog).getByRole("radio", { name: /Separate login/ }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Launch connection" }));
  await within(dialog).findByText("Waiting for sign-in in the terminal…");
  await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("cancel_login", { account: "fresh" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("remove_account", { account: "fresh" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});
it("shows the real error in the modal when launching fails", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const dialog = await openAdd(claudeInstalled({ connect_existing: new Error("No signed-in CLI account found.") }));
  await waitFor(() => expect(within(dialog).getByRole("radio", { name: /Copilot CLI/ }).textContent).toContain("Installed"));
  await userEvent.click(within(dialog).getByRole("radio", { name: /Copilot CLI/ }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Launch connection" }));
  expect((await within(dialog).findByText("No signed-in CLI account found.")).getAttribute("role")).toBe("alert");
  expect(screen.getByRole("dialog")).toBeTruthy();
});
it("a type that is not installed shows its setup guidance and cannot be launched", async () => {
  const dialog = await openAdd(ok({ detect_agents: [] }));
  await waitFor(() => expect(within(dialog).getByRole("radio", { name: /Antigravity CLI/ }).textContent).toContain("Not installed"));
  await userEvent.click(within(dialog).getByRole("radio", { name: /Antigravity CLI/ }));
  expect(within(dialog).getByText(/brew install --cask antigravity-cli/)).toBeTruthy();
  expect(within(dialog).getByText(/Install the official Antigravity CLI, then check again/)).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Launch connection" }).hasAttribute("disabled")).toBe(true);
});
it("lets a shared Claude connection coexist with a separate account", async () => {
  const dialog = await openAdd(claudeInstalled(), { ...empty, accounts: [{ id: "shared", provider: "claude", name: "Personal", color: "#8ec6a2", config_home: "/fixture/shared" }] });
  await waitFor(() => expect(within(dialog).getByRole("radio", { name: /Claude Code/ }).textContent).toContain("Installed"));
  await userEvent.click(within(dialog).getByRole("radio", { name: /Claude Code/ }));
  expect((within(dialog).getByRole("radio", { name: /Use current CLI sign-in/ }) as HTMLInputElement).disabled).toBe(true);
  expect((within(dialog).getByRole("radio", { name: /Separate login/ }) as HTMLInputElement).disabled).toBe(false);
});
it("Copilot only offers the shared CLI connection, never a separate login", async () => {
  const dialog = await openAdd(claudeInstalled());
  await waitFor(() => expect(within(dialog).getByRole("radio", { name: /Copilot CLI/ }).textContent).toContain("Installed"));
  await userEvent.click(within(dialog).getByRole("radio", { name: /Copilot CLI/ }));
  expect(within(dialog).getByText(/copilot login/)).toBeTruthy();
  expect(within(dialog).queryByRole("radio", { name: /Separate login/ })).toBeNull();
  expect(within(dialog).getByRole("button", { name: "Launch connection" }).hasAttribute("disabled")).toBe(false);
});

it("renders accounts in db order and persists a keyboard reorder", async () => {
  const onRefresh = vi.fn().mockResolvedValue(undefined);
  const db = { ...empty, accounts: [
    { id: "x", name: "First", provider: "codex", color: "#111" },
    { id: "y", name: "Second", provider: "claude", color: "#222" },
  ] } as Database;
  render(<AccountSetup db={db} native onRefresh={onRefresh} />);
  const handles = await screen.findAllByRole("button", { name: /^Reorder / });
  expect(handles.map(h => h.getAttribute("aria-label"))).toEqual(["Reorder First", "Reorder Second"]);
  fireEvent.keyDown(handles[0], { key: "ArrowDown", altKey: true });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("save_account_order", { order: ["y", "x"] }));
  await waitFor(() => expect(onRefresh).toHaveBeenCalled());
});

it("shows an alert when saving the account order fails", async () => {
  invoke.mockImplementation(async (command: string) => { if (command === "save_account_order") throw new Error("disk full"); return command === "detect_agents" ? [] : command === "detect_existing_sign_ins" ? [] : null; });
  const db = { ...empty, accounts: [
    { id: "x", name: "First", provider: "codex", color: "#111" },
    { id: "y", name: "Second", provider: "claude", color: "#222" },
  ] } as Database;
  render(<AccountSetup db={db} native onRefresh={vi.fn()} />);
  fireEvent.keyDown((await screen.findAllByRole("button", { name: /^Reorder / }))[0], { key: "ArrowDown", altKey: true });
  expect((await screen.findByText(/Could not save account order: .*disk full/)).getAttribute("role")).toBe("alert");
});

it("shows an inline Sign in button for an expired Claude account that launches login", async () => {
  invoke.mockImplementation(async (command: string) => command === "auth_check" ? { state: "expired" } : command === "detect_agents" ? [{ provider: "claude", path: "/fixture/claude" }] : command === "detect_existing_sign_ins" ? [] : null);
  render(<AccountSetup db={{ ...empty, accounts: [{ id: "luc", provider: "claude", name: "Luc", color: "#8ec6a2" }] }} native onRefresh={vi.fn().mockResolvedValue(undefined)} />);
  const button = await screen.findByRole("button", { name: "Sign in" });
  await userEvent.click(button);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("login", { account: "luc" }));
});

const claudeSetup = (extra: Record<string, unknown>) => {
  invoke.mockImplementation(ok({ detect_agents: [{ provider: "claude", path: "/fixture/claude" }] }));
  render(<AccountSetup db={{ ...empty, accounts: [{ id: "imp", provider: "claude", name: "Old", color: "#8ec6a2", ...extra }] }} native onRefresh={vi.fn().mockResolvedValue(undefined)} />);
};
it("flags an imported Claude login with an explanation and a Sign in again action", async () => {
  claudeSetup({ imported_login: true });
  const badge = await screen.findByText("Imported login");
  expect(badge.getAttribute("title")).toBe("This account uses a login copied from Terminal by an older version. It still works. Sign in again to give it its own login.");
  await userEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("login", { account: "imp" }));
});
it("does not flag an account without imported_login", async () => {
  claudeSetup({});
  await screen.findByRole("button", { name: "Edit name and color" });
  expect(screen.queryByText("Imported login")).toBeNull();
});

it("recolors a connection straight from the colour control on its row", async () => {
  const onRefresh = vi.fn().mockResolvedValue(undefined);
  render(<AccountSetup db={database()} native onRefresh={onRefresh} />);
  await userEvent.click(await screen.findByRole("button", { name: "Choose codex · work color" }));
  await userEvent.click(screen.getByRole("button", { name: "Codex · Work color: #3b82f6" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("recolor_account", { account: "a", color: "#3b82f6" }));
  await waitFor(() => expect(onRefresh).toHaveBeenCalled());
});
it("has no default-account concept in the list", async () => {
  await renderSetup();
  expect(screen.queryByText("Default")).toBeNull();
  expect(screen.queryByRole("button", { name: "Set as default" })).toBeNull();
});

it("shows the host error under the row when recoloring fails", async () => {
  const onRefresh = vi.fn().mockResolvedValue(undefined);
  invoke.mockImplementation(async (command: string) => {
    if (command === "recolor_account") throw new Error("Unknown host command: recolor_account");
    return command === "auth_check" ? { state: "valid" } : command === "detect_agents" ? [{ provider: "codex", path: "/fixture/codex" }] : command === "detect_existing_sign_ins" ? [] : null;
  });
  render(<AccountSetup db={database()} native onRefresh={onRefresh} />);
  await userEvent.click(await screen.findByRole("button", { name: /^Choose .*color$/ }));
  const swatches = screen.getAllByRole("button", { name: /color: #/ });
  await userEvent.click(swatches[swatches.length - 1]);
  const row = screen.getByRole("button", { name: "Edit name and color" }).closest("li") as HTMLElement;
  const alert = await within(row).findByText("Unknown host command: recolor_account");
  expect(alert.getAttribute("role")).toBe("alert");
  expect(onRefresh).not.toHaveBeenCalled();
});

it("does not drop an action silently while another is in flight", async () => {
  invoke.mockImplementation((command: string) => command === "recolor_account" ? new Promise(() => {}) : Promise.resolve(command === "auth_check" ? { state: "valid" } : command === "detect_agents" ? [{ provider: "codex", path: "/fixture/codex" }] : command === "detect_existing_sign_ins" ? [] : null));
  render(<AccountSetup db={database()} native onRefresh={vi.fn().mockResolvedValue(undefined)} />);
  await userEvent.click(await screen.findByRole("button", { name: /^Choose .*color$/ }));
  const swatch = screen.getAllByRole("button", { name: /color: #/ })[0];
  // Two clicks inside one batch: React has not re-rendered the controls as disabled yet.
  act(() => { fireEvent.click(swatch); fireEvent.click(swatch); });
  expect((await screen.findAllByText("Still finishing the previous action. Try again in a moment.")).length).toBeGreaterThan(0);
});

it("toggles an account with active work only after host confirmation", async () => {
  const db = database();
  const onRefresh = vi.fn().mockResolvedValue(undefined);
  const view = render(<AccountSetup db={db} native onRefresh={onRefresh} />);
  const toggle = () => screen.getByRole("switch", { name: /Enable .*Work/ });
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  fireEvent.click(toggle());
  await waitFor(() => expect(onRefresh).toHaveBeenCalled());
  expect(invoke).toHaveBeenCalledWith("set_account_enabled", { account: "a", enabled: false });
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  view.rerender(<AccountSetup db={{ ...db, accounts: [{ ...db.accounts[0], disabled: true }] }} native onRefresh={onRefresh} />);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(screen.getByText(/Existing work continues/)).toBeTruthy();
  fireEvent.click(toggle());
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("set_account_enabled", { account: "a", enabled: true }));
});
