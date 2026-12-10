import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { WebsiteLogins, previewOrigin } from "./WebsiteLogins";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => true }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
const cred = { handle: "cred-1", label: "Acme", origin: "https://app.acme.com", username_hint: "", has_password: false, selectors: {}, created_at: 1, updated_at: 1, last_used_at: null, use_count: 3 };
const op = (id: string, state: string) => ({ id, handle: "cred-1", origin: "https://app.acme.com", submit: true, state, created_at: 1, updated_at: 1700000000000 });
let creds: any[], ops: any[], closedCb: ((e: { payload: { handle: string } }) => void) | undefined, failures: Record<string, string>;
beforeEach(() => {
  creds = [cred]; ops = [op("o1", "session_applied"), op("o2", "origin_mismatch")]; failures = {}; closedCb = undefined;
  vi.mocked(listen).mockImplementation((async (_n: string, cb: any) => { closedCb = cb; return () => {}; }) as any);
  vi.mocked(invoke).mockImplementation(async (command: string, args?: any) => {
    if (failures[command]) throw new Error(failures[command]);
    if (command === "vault_list") return { credentials: creds };
    if (command === "vault_operations") return { operations: ops };
    if (command === "vault_save") { const c = { ...cred, handle: "cred-2", label: args.label, origin: args.origin }; creds = [...creds, c]; return c; }
    if (command === "vault_login_window") return undefined;
    if (command === "vault_delete") { creds = creds.filter(c => c.handle !== args.handle); return { deleted: true, cancelled_operations: 0 }; }
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const openAdd = async () => { fireEvent.click(await screen.findByRole("button", { name: /Add login/ })); return screen.findByRole("dialog"); };
const startFlow = async () => {
  const dlg = await openAdd();
  fireEvent.change(within(dlg).getByLabelText("Site URL"), { target: { value: "https://Shop.com/login" } });
  fireEvent.click(within(dlg).getByRole("button", { name: "Open sign-in window" }));
  return dlg;
};

it("renders the explainer, list, kind badge and use count", async () => {
  render(<WebsiteLogins />);
  expect(screen.getByText(/never the password/)).toBeTruthy();
  const list = await screen.findByRole("list", { name: "Saved website logins" });
  expect(within(list).getByText("Acme")).toBeTruthy();
  expect(within(list).getByText("Signed-in session")).toBeTruthy();
  expect(within(list).getByText(/used 3 times/)).toBeTruthy();
});

it("shows the empty state and an Add login button", async () => {
  creds = [];
  render(<WebsiteLogins />);
  expect(await screen.findByText(/No saved logins yet\. Add one/)).toBeTruthy();
  expect(screen.getByRole("button", { name: /Add login/ })).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("previews the normalized origin and rejects plain http", () => {
  expect(previewOrigin("HTTPS://App.Acme.com:443/login?x=1")).toEqual({ origin: "https://app.acme.com" });
  expect(previewOrigin("http://localhost:3000/x")).toEqual({ origin: "http://localhost:3000" });
  expect(previewOrigin("http://acme.com").error).toMatch(/https/);
});

it("opens the add dialog with the password section collapsed", async () => {
  render(<WebsiteLogins />);
  const dlg = await openAdd();
  expect(within(dlg).getByLabelText("Site URL")).toBeTruthy();
  expect(within(dlg).getByText("Also save username and password")).toBeTruthy();
  expect((dlg.querySelector("details") as HTMLDetailsElement).open).toBe(false);
});

it("session-only flow: saves empty credentials, opens the window, Done reloads", async () => {
  render(<WebsiteLogins />);
  const dlg = await startFlow();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("vault_save", expect.objectContaining({ label: "shop.com", origin: "https://shop.com", username: "", password: "" })));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("vault_login_window", { handle: "cred-2" }));
  expect(await within(dlg).findByText(/including any two-factor step/)).toBeTruthy();
  const lists = vi.mocked(invoke).mock.calls.filter(c => c[0] === "vault_list").length;
  fireEvent.click(within(dlg).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(vi.mocked(invoke).mock.calls.filter(c => c[0] === "vault_list").length).toBeGreaterThan(lists));
  expect(invoke).not.toHaveBeenCalledWith("vault_delete", expect.anything());
});

it("shows 'Sign-in window closed.' on the host event and keeps Done enabled", async () => {
  render(<WebsiteLogins />);
  const dlg = await startFlow();
  await within(dlg).findByText(/two-factor/);
  closedCb!({ payload: { handle: "cred-2" } });
  expect(await within(dlg).findByText("Sign-in window closed.")).toBeTruthy();
  expect((within(dlg).getByRole("button", { name: "Done" }) as HTMLButtonElement).disabled).toBe(false);
});

it("Cancel deletes the login created in this dialog", async () => {
  render(<WebsiteLogins />);
  const dlg = await startFlow();
  await within(dlg).findByText(/two-factor/);
  fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("vault_delete", { handle: "cred-2" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("shows a host error from vault_login_window in the dialog and offers retry/cancel", async () => {
  failures.vault_login_window = "no window for you";
  render(<WebsiteLogins />);
  const dlg = await startFlow();
  expect((await within(dlg).findByRole("alert")).textContent).toMatch(/no window for you/);
  expect(within(dlg).getByRole("button", { name: "Reopen window" })).toBeTruthy();
});

it("shows the host's half-filled credentials error and keeps the form", async () => {
  failures.vault_save = "username and password must both be set or both be empty";
  render(<WebsiteLogins />);
  const dlg = await openAdd();
  fireEvent.change(within(dlg).getByLabelText("Site URL"), { target: { value: "https://shop.com" } });
  fireEvent.click(within(dlg).getByText("Also save username and password"));
  fireEvent.change(within(dlg).getByLabelText("Username"), { target: { value: "bob" } });
  fireEvent.click(within(dlg).getByRole("button", { name: "Open sign-in window" }));
  expect((await within(dlg).findByRole("alert")).textContent).toMatch(/both be set or both be empty/);
  expect(invoke).not.toHaveBeenCalledWith("vault_login_window", expect.anything());
  expect(within(dlg).getByRole("button", { name: "Open sign-in window" })).toBeTruthy();
});

it("row Sign in again calls vault_login_window and shows step 2 without deleting on Cancel", async () => {
  render(<WebsiteLogins />);
  fireEvent.click(await screen.findByRole("button", { name: "Sign in again to Acme" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("vault_login_window", { handle: "cred-1" }));
  const dlg = await screen.findByRole("dialog");
  expect(await within(dlg).findByText(/including any two-factor step/)).toBeTruthy();
  fireEvent.click(within(dlg).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(invoke).not.toHaveBeenCalledWith("vault_delete", expect.anything());
});

it("Edit locks the URL and saves with the existing handle", async () => {
  render(<WebsiteLogins />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit Acme" }));
  const dlg = await screen.findByRole("dialog");
  expect((within(dlg).getByLabelText("Site URL") as HTMLInputElement).disabled).toBe(true);
  fireEvent.change(within(dlg).getByLabelText(/Label/), { target: { value: "Acme 2" } });
  fireEvent.click(within(dlg).getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("vault_save", expect.objectContaining({ handle: "cred-1", label: "Acme 2", username: "", password: "" })));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("deletes only after inline confirmation", async () => {
  render(<WebsiteLogins />);
  fireEvent.click(await screen.findByRole("button", { name: "Delete Acme" }));
  expect(invoke).not.toHaveBeenCalledWith("vault_delete", expect.anything());
  fireEvent.click(screen.getByRole("button", { name: "Confirm delete Acme" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("vault_delete", { handle: "cred-1" }));
  await waitFor(() => expect(screen.queryByText("https://app.acme.com")).toBeNull());
});

it("shows operation states in plain language including Session used", async () => {
  render(<WebsiteLogins />);
  const list = await screen.findByRole("list", { name: "Recent fill operations" });
  expect(within(list).getByText("Session used")).toBeTruthy();
  expect(within(list).getByText(/No password typed/)).toBeTruthy();
  expect(within(list).getByText("Wrong site")).toBeTruthy();
});

it("surfaces load failures loudly", async () => {
  vi.mocked(invoke).mockRejectedValue(new Error("host down"));
  render(<WebsiteLogins />);
  expect((await screen.findByRole("alert")).textContent).toMatch(/host down/);
});
