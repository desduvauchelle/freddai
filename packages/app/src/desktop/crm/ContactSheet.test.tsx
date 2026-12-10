import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { ContactSheet } from "./ContactSheet";
import { history, maya, mayaActivities, tom } from "./fixtures";
import type { ContactHistory } from "./types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => true }));
class RO { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver ??= RO;

let google: ContactHistory;
let fail: Record<string, string>;
beforeEach(() => {
  google = history; fail = {};
  vi.mocked(invoke).mockImplementation(async (command: string, args?: any) => {
    if (fail[command]) throw fail[command];
    if (command === "crm_get_contact") return { contact: args.id === "c2" ? tom : maya, activities: args.id === "c2" ? [] : mayaActivities };
    if (command === "crm_contact_history") return google;
    if (command === "crm_update_activity") return {};
    if (command === "crm_add_activity") return {};
    if (command === "crm_delete_activity") return { deleted: true };
    if (command === "crm_gmail_message") return { id: "g1", threadId: "t1", subject: "s", from: "a", to: "b", cc: "", date: 1, body: "Full body text", htmlLink: "https://mail.example/g1" };
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); });

const open = async (id = "c1") => { const onChanged = vi.fn(); render(<ContactSheet contactId={id} onClose={() => {}} onChanged={onChanged} />); await screen.findByText("To-do (1)", {}, { timeout: 3000 }).catch(() => {}); return onChanged; };

it("loads contact and history and counts gmail and gcal entries in the pills", async () => {
  await open();
  expect(invoke).toHaveBeenCalledWith("crm_get_contact", { id: "c1" });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("crm_contact_history", { email: "maya@nordic.example" }));
  expect(await screen.findByRole("button", { name: "Emails (1)" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Meetings (1)" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Notes (1)" })).toBeTruthy();
  expect(screen.getByText("Pilot dates in March?")).toBeTruthy();
  expect(screen.getByText("Faculty workshop")).toBeTruthy();
});

it("shows a quiet notice when Google is not connected", async () => {
  google = { connected: false, accounts: [], emails: [], meetings: [], errors: [] };
  await open();
  expect(await screen.findByText(/Connect a Google account in Settings → Connected accounts/)).toBeTruthy();
});

it("shows a connected-but-empty message, not the connect notice", async () => {
  google = { connected: true, accounts: [{ email: "a@x.com", services: ["gmail"] }, { email: "b@x.com", services: ["gmail"] }], emails: [], meetings: [], errors: [] };
  await open();
  expect(await screen.findByText(/No emails or meetings with maya@nordic.example in 2 connected accounts\./)).toBeTruthy();
  expect(screen.queryByText(/Connect a Google account/)).toBeNull();
});

it("shows per-account Google errors in a role=alert banner", async () => {
  google = { ...history, errors: [{ account: "me@example.com", service: "gmail", message: "quota exceeded" }] };
  await open();
  const alert = await screen.findByText(/me@example.com · gmail: quota exceeded/);
  expect(alert.closest("[role=alert]")).toBeTruthy();
});

it("does not call Google for a contact without an email", async () => {
  await open("c2");
  await screen.findByText("Tom Okafor");
  expect(invoke).not.toHaveBeenCalledWith("crm_contact_history", expect.anything());
  expect(screen.getByText(/Add an email address/)).toBeTruthy();
});

it("ticking a to-do completes it with a numeric completedAt, then reloads", async () => {
  const onChanged = await open();
  vi.mocked(invoke).mockClear();
  fireEvent.click(await screen.findByLabelText("Complete: Send revised proposal"));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("crm_update_activity", { id: "a-task", patch: { completedAt: expect.any(Number) } }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("crm_get_contact", { id: "c1" }));
  expect(onChanged).toHaveBeenCalled();
});

it("saves a note through crm_add_activity and focuses the collapsed composer", async () => {
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "Take a note…" }));
  fireEvent.change(screen.getByLabelText("Details"), { target: { value: "Call back Friday" } });
  fireEvent.click(screen.getByRole("button", { name: "Save note" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("crm_add_activity", expect.objectContaining({ contactId: "c1", kind: "note", body: "Call back Friday" })));
  const back = await screen.findByRole("button", { name: "Take a note…" });
  await waitFor(() => expect(document.activeElement).toBe(back));
});

it("shows role=alert near the composer when saving fails", async () => {
  await open();
  fail.crm_add_activity = "disk full";
  fireEvent.click(await screen.findByRole("button", { name: "Take a note…" }));
  fireEvent.change(screen.getByLabelText("Details"), { target: { value: "x" } });
  fireEvent.click(screen.getByRole("button", { name: "Save note" }));
  expect((await screen.findByRole("alert")).textContent).toContain("disk full");
});

it("lazily loads a gmail body on expand and links to Gmail", async () => {
  await open();
  fireEvent.click(await screen.findByRole("button", { name: /Pilot dates in March\?/ }));
  expect(await screen.findByText("Full body text")).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith("crm_gmail_message", { account: "me@example.com", messageId: "g1" });
  expect((screen.getByText("Open in Gmail").closest("a") as HTMLAnchorElement).href).toBe("https://mail.example/g1");
  expect((screen.getByRole("button", { name: "Reply" }) as HTMLButtonElement).title).toBe("Coming soon");
});

it("shows the gmail fetch error inline", async () => {
  fail.crm_gmail_message = "token expired";
  await open();
  fireEvent.click(await screen.findByRole("button", { name: /Pilot dates in March\?/ }));
  expect((await screen.findByText(/token expired/)).closest("[role=alert]")).toBeTruthy();
});

it("deletes a local activity only after the second click", async () => {
  await open();
  const note = (await screen.findByText("Budget sits with the dean.")).closest("li")!;
  fireEvent.click(within(note).getByRole("button", { name: "Delete entry" }));
  expect(invoke).not.toHaveBeenCalledWith("crm_delete_activity", expect.anything());
  fireEvent.click(within(note).getByRole("button", { name: "Confirm: Delete entry" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("crm_delete_activity", { id: "a-note" }));
});

it("reopens a completed task with completedAt null", async () => {
  await open();
  fireEvent.click(await screen.findByRole("button", { name: "Reopen" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("crm_update_activity", { id: "a-done", patch: { completedAt: null } }));
});

it("shows role=alert when the contact fails to load", async () => {
  fail.crm_get_contact = "no such contact";
  render(<ContactSheet contactId="c1" onClose={() => {}} onChanged={() => {}} />);
  expect((await screen.findByRole("alert")).textContent).toContain("no such contact");
});
