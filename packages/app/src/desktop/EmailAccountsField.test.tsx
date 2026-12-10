// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { EmailAccountsField, emailServiceSources, normalizeEmailAccounts, type OtherEmailSource } from "./EmailAccountsField";
import { WorkspaceSettings } from "./WorkspaceSettings";
import { createMockGoogleHost, mockAccounts } from "./google-mocks";
import type { FollowupSource, GoogleAccount } from "../google";
import type { Project, Workspace } from "./types";

afterEach(cleanup);
const ok: GoogleAccount = { ...mockAccounts[0], email: "alex@example.com" };
const reauth: GoogleAccount = { ...mockAccounts[1], email: "alex@studio.example" };
const calendarOnly: GoogleAccount = { email: "cal@example.com", name: "Cal", services: ["calendar"], status: "ok", lastError: null, connectedAt: "2026-10-02T09:15:00Z" };
const source = (over: Partial<FollowupSource> = {}): FollowupSource => ({ account: "alex@example.com", projects: ["p"], last_checked_at: null, last_suggested_at: null, pending: 0, last_error: null, ...over });

const svc = (email: string, over: Partial<OtherEmailSource> = {}): OtherEmailSource => ({ id: `service:${email}`, label: email, detail: "Gmail", reason: "Connected, but follow-up suggestions only read Google accounts with Gmail for now", email, ...over });
const apple: OtherEmailSource = { id: "apple-mail", label: "Apple Mail", detail: "2 accounts", reason: "Read-only on this Mac" };
const openMenu = () => userEvent.click(screen.getByRole("button", { name: "Add email account" }));

it("shows only linked accounts, never every connected one, and no checkboxes", () => {
  render(<EmailAccountsField value={["Alex@Example.com"]} onChange={() => {}} accounts={[ok, reauth, calendarOnly]} others={[svc("me@composio.example")]} />);
  expect(screen.getByText("alex@example.com")).toBeTruthy();
  expect(screen.queryByText("alex@studio.example")).toBeNull();
  expect(screen.queryByText("me@composio.example")).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.getByText(/Agents in this project use these accounts as their mailbox by default/)).toBeTruthy();
  expect(normalizeEmailAccounts([" A@B.com", "a@b.com", ""])).toEqual(["a@b.com"]);
});
it("shows an empty state when nothing is linked", () => {
  render(<EmailAccountsField value={[]} onChange={() => {}} accounts={[ok]} />);
  expect(screen.getByText("No email accounts linked. Use + to add one.")).toBeTruthy();
});
it("uses workspace wording for the workspace variant", () => {
  render(<EmailAccountsField variant="workspace" value={[]} onChange={() => {}} accounts={[ok]} />);
  expect(screen.getByText(/Agents in the projects in this workspace use these accounts/)).toBeTruthy();
});
it("adds a Google account from the + menu with its nickname, and lists only what is left", async () => {
  const onChange = vi.fn();
  const named = { ...reauth, name: "Studio" };
  render(<EmailAccountsField value={["alex@example.com"]} onChange={onChange} accounts={[ok, named, calendarOnly]} />);
  await openMenu();
  expect(screen.queryByRole("menuitem", { name: /^alex@example\.com/ })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: /cal@example\.com/ })).toBeNull();
  const item = await screen.findByRole("menuitem", { name: /alex@studio\.example.*Studio/ });
  await userEvent.click(item);
  expect(onChange).toHaveBeenLastCalledWith(["alex@example.com", "alex@studio.example"]);
});
it("removes a directly linked account", () => {
  const onChange = vi.fn();
  render(<EmailAccountsField value={["alex@example.com", "alex@studio.example"]} onChange={onChange} accounts={[ok, reauth]} />);
  fireEvent.click(screen.getByRole("button", { name: "Remove alex@example.com" }));
  expect(onChange).toHaveBeenLastCalledWith(["alex@studio.example"]);
});
it("shows inherited accounts with their workspace and no remove button, and does not offer them to add", async () => {
  render(<EmailAccountsField value={[]} onChange={() => {}} accounts={[ok]} inherited={[{ account: "alex@example.com", workspace: "Studio" }]} />);
  expect(screen.getByText("alex@example.com")).toBeTruthy();
  expect(screen.getByText(/from workspace Studio/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
  await openMenu();
  expect(await screen.findByText("All connected accounts are already added")).toBeTruthy();
});
it("keeps disconnected and needs-reauth linked accounts visible with a warning", () => {
  render(<EmailAccountsField value={["gone@example.com", "alex@studio.example"]} onChange={() => {}} accounts={[ok, reauth]} />);
  expect(screen.getByText("Not connected")).toBeTruthy();
  expect(screen.getByText("Needs sign-in again")).toBeTruthy();
});
it("renders host errors and pending counts for linked accounts", () => {
  render(<EmailAccountsField value={["alex@example.com"]} onChange={() => {}} accounts={[ok]} status={[source({ last_error: "Gmail returned 403: quota", pending: 3 })]} />);
  expect(screen.getByRole("alert").textContent).toContain("Gmail returned 403: quota");
  expect(screen.getByText("3 waiting to be checked")).toBeTruthy();
});
it("shows a loud load error", () => {
  render(<EmailAccountsField value={[]} onChange={() => {}} accounts={[ok]} loadError="unknown operation email_followups_status" />);
  expect(screen.getByRole("alert").textContent).toContain("unknown operation");
});
it("menu says nothing is connected, and keeps Open Connected accounts as its last item", async () => {
  const open = vi.fn();
  render(<EmailAccountsField value={[]} onChange={() => {}} accounts={[calendarOnly]} onOpenAccounts={open} />);
  await openMenu();
  expect(await screen.findByText("No email accounts connected yet")).toBeTruthy();
  const items = screen.getAllByRole("menuitem");
  expect(items[items.length - 1].textContent).toBe("Open Connected accounts");
  await userEvent.click(items[items.length - 1]);
  expect(open).toHaveBeenCalled();
});
it("links a service mailbox from the menu, notes the limitation and does not call it not connected", async () => {
  const onChange = vi.fn();
  const { rerender } = render(<EmailAccountsField value={[]} onChange={onChange} accounts={[ok]} others={[svc("Me@Composio.example"), apple]} />);
  await openMenu();
  expect(screen.queryByRole("menuitem", { name: /Apple Mail/ })).toBeNull();
  await userEvent.click(await screen.findByRole("menuitem", { name: /me@composio\.example.*Gmail/ }));
  expect(onChange).toHaveBeenLastCalledWith(["me@composio.example"]);
  rerender(<EmailAccountsField value={["me@composio.example"]} onChange={onChange} accounts={[ok]} others={[svc("Me@Composio.example"), apple]} />);
  const row = screen.getByText("me@composio.example").closest("li") as HTMLElement;
  expect(within(row).getByText(/Linked\. Follow-up suggestions only read Google accounts with Gmail for now/)).toBeTruthy();
  expect(within(row).queryByText("Not connected")).toBeNull();
  expect(within(row).getByRole("button", { name: "Remove me@composio.example" })).toBeTruthy();
});
it("withholds the empty menu messages while loading", async () => {
  render(<EmailAccountsField value={[]} onChange={() => {}} accounts={[]} loading />);
  expect(screen.getByText(/Loading connected accounts/)).toBeTruthy();
  await openMenu();
  expect(screen.queryByText("No email accounts connected yet")).toBeNull();
});
it("workspace edits unrelated to email keep email_accounts, and email edits send the array", async () => {
  const project: Project = { id: "p", name: "Alpha", path: "/a", color: "#fff", policy: "inherit", account: null, last: null };
  const workspace: Workspace = { id: "w", name: "Personal", color: "#b59ae9", projects: [], email_accounts: ["alex@example.com"] };
  const save = vi.fn().mockResolvedValue(true);
  const host = createMockGoogleHost({ accounts: [ok, reauth], followups: [] });
  render(<WorkspaceSettings projects={[project]} workspaces={[workspace]} disabled={false} onSave={save} googleCommand={host.command} />);
  await userEvent.click(await screen.findByRole("button", { name: "Add email account" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: /alex@studio\.example/ }));
  expect(save).toHaveBeenLastCalledWith([{ ...workspace, email_accounts: ["alex@example.com", "alex@studio.example"] }]);
  const name = screen.getByLabelText("Name for Personal");
  fireEvent.change(name, { target: { value: "Home" } }); fireEvent.blur(name);
  expect(save).toHaveBeenLastCalledWith([{ ...workspace, name: "Home" }]);
  expect(host.calls.map(c => c.operation)).toContain("email_followups_status");
});
it("picks only active email-capable services that are not already a Google Gmail account", () => {
  const svc = (id: string, toolkit: string, account: string | null, status: "active" | "failed" = "active") => ({ id, provider: "Composio", toolkit, label: toolkit, account, status, connectedAt: null, lastError: null });
  const status = { provider: "Composio", configured: true, verified: true, error: null, toolkits: [{ slug: "outlook", label: "Outlook", kinds: ["email"] }, { slug: "slack", label: "Slack", kinds: ["chat"] }],
    services: [svc("1", "outlook", "a@x.org"), svc("2", "slack", "s"), svc("3", "outlook", "b@x.org", "failed"), svc("4", "outlook", "Alex@Example.com")] };
  expect(emailServiceSources(status, new Set(["alex@example.com"])).map(o => [o.label, o.email])).toEqual([["a@x.org", "a@x.org"]]);
  expect(emailServiceSources(null, new Set())).toEqual([]);
});
