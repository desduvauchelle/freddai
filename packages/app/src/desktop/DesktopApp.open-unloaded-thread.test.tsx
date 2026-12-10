import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { empty } from "./types";
import { DesktopApp } from "./DesktopApp";

/** A fake host with the lazy-transcript protocol: threads that are not open (or that the client does not
 * report in `loadedThreads`) carry no messages, only a summary; an idle poll at the current revision is `unchanged`. */
const push = vi.hoisted(() => ({ handlers: new Map<string, (e: { payload: unknown }) => void>(), changed(revision = 1) { push.handlers.get("host://changed")?.({ payload: { revision } }); } }));
const host = vi.hoisted(() => ({ revision: 5, short: false, calls: [] as { revision: number; openThreads: string[]; loadedThreads?: string[] }[] }));
const COUNT = 12;
const transcript = Array.from({ length: COUNT }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "assistant" : "user", text: `Transcript line ${String(i).padStart(2, "0")}` }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
  if (command === "snapshot_since") {
    const call = { revision: args.revision as number, openThreads: (args.openThreads as string[]) ?? [], loadedThreads: args.loadedThreads as string[] | undefined };
    host.calls.push(call);
    const whole = call.openThreads.filter(id => !(call.loadedThreads ?? []).includes(id));
    if (call.revision === host.revision && !whole.length) return { revision: host.revision, hostId: "h", unchanged: true };
    const session = (id: string, title: string) => {
      const open = call.openThreads.includes(id);
      const messages = open ? (host.short ? transcript.slice(-1) : transcript) : [];
      return { id, title, project: "Alpha", account: "", status: "done", updated: 100, messages, transcriptLoaded: open,
        summary: { message_count: COUNT, user_message_count: COUNT / 2, first_user_text: transcript[0].text, last_assistant_text: transcript[COUNT - 1].text, last_message_at: 100 },
        pending: null, error: null };
    };
    return { ...empty, full: true, revision: host.revision, hostId: "h",
      projects: [{ id: "Alpha", name: "Alpha project", path: "/fixture/Alpha", color: "#888", policy: "inherit", account: null, last: null }],
      sessions: [session("x", "Long thread"), session("y", "Other thread")] };
  }
  if (command === "updater_state") return { state: "idle" };
  return null;
}) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (event: string, handler: (e: { payload: unknown }) => void) => { push.handlers.set(event, handler); return () => push.handlers.delete(event); }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
beforeEach(() => {
  localStorage.clear(); localStorage.setItem('freddai.home.layout', 'classic'); host.revision = 5; host.short = false; host.calls = [];
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
async function openLongThread() {
  fireEvent.click(within(await screen.findByRole("group", { name: "Thread view" })).getByRole("button", { name: "Recent view" }));
  fireEvent.click((await screen.findAllByText("Long thread"))[0]);
}

it("opening a thread whose transcript is not loaded renders its whole transcript", async () => {
  render(<DesktopApp />);
  await openLongThread();
  for (const m of transcript) expect(await screen.findByText(m.text)).toBeTruthy();
  // The open request did not claim to hold the thread, so the host had to send it whole.
  const opened = host.calls.find(c => c.openThreads.includes("x"));
  expect(opened?.loadedThreads ?? []).not.toContain("x");
  // Later polls report it as held, so idle polls stay `unchanged` (no resend every tick).
  push.changed(); // the next pushed change fetches again, now reporting the thread as held
  await waitFor(() => expect(host.calls.some(c => c.loadedThreads?.includes("x"))).toBe(true), { timeout: 6000 });
}, 10000);

it("a conversation shorter than its summary is refetched and then reported, never shown as complete", async () => {
  host.short = true;
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<DesktopApp />);
  await openLongThread();
  expect(await screen.findByText(/did not load completely \(1 of 12 messages\)/)).toBeTruthy();
  expect(errors.mock.calls.some(([line]) => String(line).includes('"event":"desktop.transcript_short"'))).toBe(true);
  errors.mockRestore();
});
