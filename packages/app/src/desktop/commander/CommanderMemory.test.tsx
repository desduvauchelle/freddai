import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Memory } from "./api";

const api = vi.hoisted(() => ({ memory: vi.fn(), memorySave: vi.fn() }));
vi.mock("./api", () => ({ commanderApi: api }));
import { MemoryTab } from "./CommanderMemory";

const mem = (id: string, over: Partial<Memory> = {}): Memory => ({
  id, kind: "fact", text: `Memory ${id}`, confidence: 0.9, pinned: false, status: "active", project: null, source_thread: null,
  created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z", ...over,
});
const all = [
  mem("a", { source: { kind: "owner_message", quote: "I prefer tabs", thread: "t-1", message_id: "m-9" } }),
  mem("b", { source: { kind: "external" } }),
  mem("c", { source: { kind: "assistant_inference" } }),
  mem("d", { source: { kind: "execution_evidence", note: "ran the tests", verified_at: 1760000000 } }),
  mem("e", { source: { kind: "legacy_unverified" } }),
  mem("f"),
];
beforeEach(() => { api.memory.mockResolvedValue(all); api.memorySave.mockResolvedValue({}); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });
const row = async (id: string) => (await screen.findByText(`Memory ${id}`)).closest("li")!;

it("shows a source badge per kind, with missing source as Unverified", async () => {
  render(<MemoryTab />);
  expect(within(await row("a")).getByText("You said")).toBeTruthy();
  expect(within(await row("b")).getByText("From a source")).toBeTruthy();
  expect(within(await row("c")).getByText("Inferred")).toBeTruthy();
  expect(within(await row("d")).getByText("Verified by run")).toBeTruthy();
  expect(within(await row("e")).getByText("Unverified")).toBeTruthy();
  expect(within(await row("f")).getByText("Unverified")).toBeTruthy();
});

it("treats confirmed_by_owner as You said and drops its Confirm button", async () => {
  api.memory.mockResolvedValue([mem("g", { source: { kind: "assistant_inference" }, confirmed_by_owner: true })]);
  render(<MemoryTab />);
  const r = await row("g");
  expect(within(r).getByText("You said")).toBeTruthy();
  expect(within(r).queryByRole("button", { name: /Confirm memory/ })).toBeNull();
});

it("confirm saves confirmed_by_owner then reloads; only on unverified, inferred and source rows", async () => {
  render(<MemoryTab />);
  expect(within(await row("a")).queryByRole("button", { name: /Confirm memory/ })).toBeNull();
  expect(within(await row("d")).queryByRole("button", { name: /Confirm memory/ })).toBeNull();
  fireEvent.click(within(await row("c")).getByRole("button", { name: /Confirm memory/ }));
  await waitFor(() => expect(api.memorySave).toHaveBeenCalledWith({ id: "c", confirmed_by_owner: true }));
  await waitFor(() => expect(api.memory).toHaveBeenCalledTimes(2));
  expect(within(await row("b")).getByRole("button", { name: /Confirm memory/ })).toBeTruthy();
});

it("confirm disables while in flight and shows errors inline", async () => {
  let reject!: (e: Error) => void;
  api.memorySave.mockReturnValue(new Promise((_, r) => { reject = r; }));
  render(<MemoryTab />);
  const btn = within(await row("e")).getByRole("button", { name: /Confirm memory/ }) as HTMLButtonElement;
  fireEvent.click(btn);
  await waitFor(() => expect(btn.disabled).toBe(true));
  reject(new Error("boom"));
  expect((await screen.findByRole("alert")).textContent).toContain("Couldn't confirm memory: boom");
  expect(btn.disabled).toBe(false);
});

it("filter chips narrow the list", async () => {
  render(<MemoryTab />);
  await row("a");
  fireEvent.click(screen.getByRole("button", { name: "You said" }));
  expect(screen.queryByText("Memory b")).toBeNull();
  expect(screen.getByText("Memory a")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Evidence" }));
  expect(screen.getByText("Memory d")).toBeTruthy();
  expect(screen.queryByText("Memory a")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Unverified" }));
  expect(screen.getByText("Memory e")).toBeTruthy(); expect(screen.getByText("Memory f")).toBeTruthy(); expect(screen.getByText("Memory c")).toBeTruthy();
  expect(screen.queryByText("Memory d")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "All" }));
  expect(screen.getByText("Memory a")).toBeTruthy();
});

it("expanding a row shows quote, thread link, ids, note", async () => {
  render(<MemoryTab />);
  fireEvent.click(within(await row("a")).getByRole("button", { name: /source for memory/ }));
  expect(screen.getByText("I prefer tabs").tagName).toBe("BLOCKQUOTE");
  expect(screen.getByRole("link", { name: "t-1" }).getAttribute("href")).toBe("freddai://thread/t-1");
  expect(screen.getByText("m-9")).toBeTruthy();
  fireEvent.click(within(await row("d")).getByRole("button", { name: /source for memory/ }));
  expect(screen.getByText("ran the tests")).toBeTruthy();
});

it("renders the supersession chain and hides replaced rows until toggled", async () => {
  api.memory.mockResolvedValue([
    mem("old", { text: "Lives in Paris", superseded_by: "new", source: { kind: "owner_message", quote: "I live in Paris" } }),
    mem("new", { text: "Lives in Berlin", supersedes: "old", source: { kind: "owner_message" } }),
  ]);
  render(<MemoryTab />);
  const n = (await screen.findByText("Lives in Berlin")).closest("li")!;
  expect(screen.queryByText("Lives in Paris")).toBeNull();
  fireEvent.click(within(n).getByRole("button", { name: /source for memory/ }));
  expect(within(n).getByText("Replaces: Lives in Paris")).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: /Show replaced/ }));
  const o = screen.getByText("Lives in Paris").closest("li")!;
  expect(o.getAttribute("data-replaced")).toBe("true");
  expect(within(o).queryByRole("button", { name: /Confirm memory/ })).toBeNull();
  fireEvent.click(within(o).getByRole("button", { name: /source for memory/ }));
  expect(within(o).getByText("Replaced by: Lives in Berlin")).toBeTruthy();
  expect(within(o).getByText("I live in Paris")).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: /Show replaced/ }));
  expect(screen.queryByText("Lives in Paris")).toBeNull();
});
