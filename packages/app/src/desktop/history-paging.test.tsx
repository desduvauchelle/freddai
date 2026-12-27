import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { empty } from "./types";
import { DesktopApp } from "./DesktopApp";
import { openThreadFromHome } from "./home-test-helpers";

/** The Mac transcript pages like the phone's: these mount the real app and count `thread_history` requests. */
const host = vi.hoisted(() => ({ rows: [] as { id: string; role: string; text: string }[], pages: 0, inFlight: 0, overlap: 0, delay: 0, fail: false }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
  if (command === "snapshot_since") {
    const loaded = ((args.loadedThreads as string[]) ?? []).includes("x"), open = ((args.openThreads as string[]) ?? []).includes("x");
    if (args.revision === 5 && (!open || loaded)) return { revision: 5, hostId: "h", unchanged: true };
    const start = host.rows.length - 40;
    return { ...empty, full: true, revision: 5, hostId: "h",
      projects: [{ id: "Alpha", name: "Alpha project", path: "/fixture/Alpha", color: "#888", policy: "inherit", account: null, last: null }],
      sessions: [{ id: "x", title: "Long thread", project: "Alpha", account: "", status: "done", updated: 100, messages: open ? host.rows.slice(start) : [], historyBefore: open ? host.rows[start].id : null, transcriptLoaded: open,
        summary: { message_count: host.rows.length, user_message_count: 1, first_user_text: "a", last_assistant_text: "b", last_message_at: 100 }, pending: null, error: null }] };
  }
  if (command === "thread_history") {
    host.pages++; host.overlap = Math.max(host.overlap, ++host.inFlight);
    try {
      await new Promise(r => setTimeout(r, host.delay));
      if (host.fail) throw new Error("offline");
      const end = host.rows.findIndex(m => m.id === args.before), start = Math.max(0, end - 60);
      return { messages: host.rows.slice(start, end), before: start > 0 ? host.rows[start].id : null };
    } finally { host.inFlight--; }
  }
  if (command === "updater_state") return { state: "idle" };
  return null;
}) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));

const row = (n: number, hidden = false) => ({ id: `L${n}`, role: hidden ? "tool" : n % 2 ? "user" : "assistant", text: hidden ? "{}" : `row ${n} end` });
const tick = (ms = 0) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
const drawn = (el: Element) => (el.textContent?.match(/row \d+ end/g) ?? []).length;
beforeEach(() => {
  localStorage.clear(); Object.assign(host, { pages: 0, inFlight: 0, overlap: 0, delay: 0, fail: false });
  HTMLElement.prototype.scrollIntoView = vi.fn(); HTMLElement.prototype.hasPointerCapture = () => false;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(700);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) { return Math.max(700, drawn(this) * 100); });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function open(rows: typeof host.rows) {
  host.rows = rows;
  render(<DesktopApp />);
  await openThreadFromHome("Long thread");
  const el = await waitFor(() => { const v = [...document.querySelectorAll<HTMLElement>(".chat-transcript")].find(v => drawn(v) > 0); if (!v) throw new Error("no transcript"); return v; });
  await tick(60);
  return el;
}
/** One trackpad scroll: wheel and scroll events that end near the top. `momentum` keeps its own offset instead of the anchored one. */
async function wheelBurst(el: HTMLElement, { events = 50, momentum = false } = {}) {
  let top = 162;
  for (let i = 0; i < events; i++) {
    top = Math.max(0, (i > 0 && !momentum && el.scrollTop > top ? el.scrollTop : top) - 3);
    el.scrollTop = top;
    await act(async () => { fireEvent.wheel(el, { deltaY: -3 }); fireEvent.scroll(el); await new Promise(r => setTimeout(r, 4)); });
  }
  await tick(120);
}
const plain = Array.from({ length: 6000 }, (_, i) => row(i)), mostlyHidden = Array.from({ length: 6000 }, (_, i) => row(i, i < 5960));

const button = () => document.querySelector(".transcript-load-older") as HTMLButtonElement | null;

// Before the fix, same harness: 50 requests for 50 events in both the momentum and the hidden-pages case.
it.each([["the reader is anchored", false], ["momentum overrides the anchor", true]])("a burst of 50 wheel and scroll events asks for one page (%s)", async (_label, momentum) => {
  const el = await open(plain);
  expect(host.pages).toBe(0);
  await wheelBurst(el, { momentum });
  expect(host.pages).toBe(1);
}, 20000);

it("a burst over pages that draw nothing is one bounded load", async () => {
  await wheelBurst(await open(mostlyHidden));
  expect(host.pages).toBe(5);
  expect(host.overlap).toBe(1);
}, 20000);

it("a slow page is asked for once, and a later deliberate scroll loads the next", async () => {
  const el = await open(plain);
  host.delay = 600;
  await wheelBurst(el, { momentum: true });
  expect(host.pages).toBe(1);
  expect(button()!.disabled).toBe(true);
  await waitFor(() => expect(button()!.disabled).toBe(false), { timeout: 3000 });
  host.delay = 0;
  await tick(250);
  await wheelBurst(el);
  expect(host.pages).toBe(2);
  expect(host.overlap).toBe(1);
}, 20000);

it("stops at the start of the history, and layout scroll events without a gesture never load", async () => {
  const el = await open(plain.slice(0, 100));
  for (let i = 0; i < 50; i++) { el.scrollTop = 159 - i * 3; await act(async () => { fireEvent.scroll(el); }); }
  await tick(30);
  expect(host.pages).toBe(0);
  await wheelBurst(el);
  expect(host.pages).toBe(1);
  expect(button()).toBeNull();
  await tick(250); await wheelBurst(el);
  expect(host.pages).toBe(1);
}, 20000);

it("a failed page asks once and waits for the button", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const el = await open(plain);
  host.fail = true;
  await wheelBurst(el, { momentum: true }); await tick(250); await wheelBurst(el, { momentum: true });
  expect(host.pages).toBe(1);
  host.fail = false;
  fireEvent.click(button()!); await tick(60);
  expect(host.pages).toBe(2);
}, 20000);

it("fills a pane of hidden rows with a bounded number of pages", async () => {
  await open(Array.from({ length: 6000 }, (_, i) => row(i, i < 5999)));
  await waitFor(() => expect(host.pages).toBe(40), { timeout: 8000 });
  await tick(100);
  expect(host.pages).toBe(40);
}, 20000);
