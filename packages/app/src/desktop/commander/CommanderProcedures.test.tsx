import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Procedure } from "./api";

const api = vi.hoisted(() => ({ procedures: vi.fn(), procedureSave: vi.fn() }));
vi.mock("./api", () => ({ commanderApi: api }));

import { ProceduresTab } from "./CommanderProcedures";

const proc = (id: string, over: Partial<Procedure> = {}): Procedure => ({
  id, name: `Procedure ${id}`, domain: "web:billing.example.com", version: 2, status: "active", preconditions: ["Signed in"],
  steps: [{ order: 1, action: "Open Billing", expect: "Billing page" }, { order: 2, action: "Click Download" }],
  expected_evidence: ["A PDF downloads"], failed_approaches: ["Direct URL redirects"], invalidation: ["Menu renamed"],
  source_thread: "thread-9", project: null, source_summary: "Learned in a thread", owner_edited: false,
  use_count: 3, success_count: 2, failure_count: 1, last_used_at: null, last_verified_at: "2026-11-10T10:00:00Z",
  invalidated_at: null, invalidated_reason: null, redaction_notes: ["Removed 1 email address"], created_at: "2026-11-01T10:00:00Z", updated_at: "2026-11-10T10:00:00Z", ...over,
});

beforeEach(() => {
  api.procedures.mockResolvedValue([proc("a"), proc("b", { status: "candidate" }), proc("c", { status: "invalidated", invalidated_reason: "page_changed: login moved", invalidated_at: "2026-11-12T10:00:00Z" })]);
  api.procedureSave.mockResolvedValue(proc("a"));
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("renders procedures grouped by status and expands the details", async () => {
  render(<ProceduresTab />);
  const proven = await screen.findByRole("region", { name: "Active & tested" });
  expect(within(proven).getByText("Procedure a")).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "Candidates" })).getByText("Procedure b")).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "Disabled & invalidated" })).getByText("Procedure c")).toBeTruthy();
  expect(screen.getAllByText(/v2 · used 3x, 2 succeeded/)).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", { name: "Procedure a" }));
  expect(screen.getByText("Open Billing -> expect: Billing page")).toBeTruthy();
  expect(screen.getByText("Menu renamed")).toBeTruthy();
  expect(screen.getByText("Removed 1 email address")).toBeTruthy();
  expect(screen.getByRole("link", { name: "thread-9" }).getAttribute("href")).toBe("freddai://thread/thread-9");
});

it("disables and re-enables, and invalidates", async () => {
  render(<ProceduresTab />);
  fireEvent.click(await screen.findByRole("button", { name: "Disable procedure: Procedure a" }));
  await waitFor(() => expect(api.procedureSave).toHaveBeenCalledWith({ id: "a", status: "disabled" }));
  fireEvent.click(screen.getByRole("button", { name: "Enable procedure: Procedure c" }));
  await waitFor(() => expect(api.procedureSave).toHaveBeenCalledWith({ id: "c", status: "active" }));
  fireEvent.click(screen.getByRole("button", { name: "Invalidate procedure: Procedure b" }));
  await waitFor(() => expect(api.procedureSave).toHaveBeenCalledWith({ id: "b", status: "invalidated" }));
});

it("editing saves a patch with name, steps and the version it read", async () => {
  render(<ProceduresTab />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit procedure: Procedure a" }));
  fireEvent.change(screen.getByLabelText("Procedure name"), { target: { value: "Better name" } });
  fireEvent.change(screen.getByLabelText("Procedure steps"), { target: { value: "Open Billing\nClick Invoices\n" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(api.procedureSave).toHaveBeenCalledWith({
    id: "a", expected_version: 2, name: "Better name",
    steps: [{ action: "Open Billing", detail: null, expect: "Billing page" }, { action: "Click Invoices" }],
  }));
});

it("shows save failures loudly", async () => {
  api.procedureSave.mockRejectedValue(new Error("Procedure changed since you read it (now v3); re-read and retry"));
  render(<ProceduresTab />);
  fireEvent.click(await screen.findByRole("button", { name: "Disable procedure: Procedure a" }));
  expect((await screen.findByRole("alert")).textContent).toContain("now v3");
});
