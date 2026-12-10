import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { CrmSettings } from "./CrmSettings";
import { listItems, maya, mayaActivities, history } from "./fixtures";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => true }));
class RO { observe() {} unobserve() {} disconnect() {} }
(globalThis as any).ResizeObserver ??= RO;

let items = listItems;
beforeEach(() => {
  items = listItems;
  vi.mocked(invoke).mockImplementation(async (command: string, args?: any) => {
    if (command === "crm_list_contacts") return { items };
    if (command === "crm_save_contact") return { ...maya, id: "new-1", firstName: args.contact.firstName };
    if (command === "crm_get_contact") return { contact: maya, activities: mayaActivities };
    if (command === "crm_contact_history") return history;
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); });

it("renders contacts from crm_list_contacts with next step and count", async () => {
  render(<CrmSettings />);
  const row = await screen.findByRole("button", { name: /Maya Lindqvist/ });
  expect(within(row).getByText("Send revised proposal")).toBeTruthy();
  expect(within(row).getByText(/Overdue/)).toBeTruthy();
  expect(screen.getByText("2 contacts")).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith("crm_list_contacts", { includeArchived: false });
});

it("shows the empty state", async () => {
  items = [];
  render(<CrmSettings />);
  expect(await screen.findByText("No contacts yet. Add one, or ask an agent to.")).toBeTruthy();
});

it("debounces the search box into the query argument", async () => {
  render(<CrmSettings />);
  await screen.findByRole("button", { name: /Maya Lindqvist/ });
  vi.mocked(invoke).mockClear();
  const box = screen.getByLabelText("Search contacts");
  fireEvent.change(box, { target: { value: "m" } });
  fireEvent.change(box, { target: { value: "maya" } });
  expect(invoke).not.toHaveBeenCalled();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("crm_list_contacts", { query: "maya", includeArchived: false }));
  expect(vi.mocked(invoke).mock.calls.filter(c => c[0] === "crm_list_contacts")).toHaveLength(1);
});

it("filters Needs follow-up client-side", async () => {
  render(<CrmSettings />);
  await screen.findByRole("button", { name: /Tom Okafor/ });
  fireEvent.click(screen.getByLabelText("Needs follow-up"));
  expect(screen.queryByRole("button", { name: /Tom Okafor/ })).toBeNull();
  expect(screen.getByRole("button", { name: /Maya Lindqvist/ })).toBeTruthy();
});

it("creates a contact from the dialog, then refreshes and opens its sheet", async () => {
  render(<CrmSettings />);
  await screen.findByRole("button", { name: /Maya Lindqvist/ });
  fireEvent.click(screen.getByRole("button", { name: /New contact/ }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("First name"), { target: { value: "Ada" } });
  fireEvent.change(within(dialog).getByLabelText("Last name"), { target: { value: "Lovelace" } });
  fireEvent.change(within(dialog).getByLabelText("Email"), { target: { value: "ada@example.com" } });
  fireEvent.change(within(dialog).getByLabelText(/Tags/), { target: { value: "vip, early " } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Create contact" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("crm_save_contact", { contact: { firstName: "Ada", lastName: "Lovelace", email: "ada@example.com", tags: ["vip", "early"] } }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("crm_get_contact", { id: "new-1" }));
  expect(vi.mocked(invoke).mock.calls.filter(c => c[0] === "crm_list_contacts").length).toBeGreaterThan(1);
});

it("shows a role=alert when loading fails", async () => {
  vi.mocked(invoke).mockRejectedValue("database is locked");
  render(<CrmSettings />);
  expect((await screen.findByRole("alert")).textContent).toContain("database is locked");
});
