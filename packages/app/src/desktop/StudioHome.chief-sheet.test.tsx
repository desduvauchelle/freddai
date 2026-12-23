import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { HomeView } from "./HomeView";
import { resolveHomeLaunch } from "./home-launch";
import { resetDrafts } from "./drafts";
import type { Account, Project, Session } from "./types";

vi.mock("./commander/useCommander", () => ({ useCommander: () => ({
  state: { thread_id: "chief-1", project: { id: "chief", name: "Freddie" }, status: { needs_you: 8, running: 1, done_today: 2 } },
  loaded: true, proposals: [], todos: [], activity: [], error: "", refresh: async () => {}, exists: true }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({ date: "", summary: null, running: false, error: null, threads: 0 })) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
vi.mock("./VoiceControls", () => ({ MicButton: () => <button type="button">mic</button>, VoiceNotice: () => null }));
HTMLElement.prototype.scrollIntoView ??= () => {};
afterEach(() => { cleanup(); resetDrafts(); localStorage.clear(); });

const account: Account = { id: "a", name: "Main", provider: "claude", color: "#fff" };
const project: Project = { id: "alpha", name: "Alpha", path: "/p/alpha", color: "#888", policy: "inherit", account: null, last: null };
const home: Project = { id: "home", name: "Personal Agent Home", path: "/p/home", color: "#888", policy: "inherit", account: null, last: null };
const chiefProject: Project = { id: "chief", name: "Freddie", path: "/p/chief", color: "#888", policy: "inherit", account: null, last: null, kind: "commander" } as Project;
const NOW = Date.now();
const thread = (id: string, over: Partial<Session> = {}): Session => ({ id, title: `Title ${id}`, project: "alpha", account: "a", status: "done", updated: NOW - 1000, provider_id: null, messages: [], origin: { kind: "commander", thread: "chief-1" }, ...over } as Session);
const base = (over: Record<string, unknown> = {}): ComponentProps<typeof HomeView> => ({
  sessions: [
    thread("old", { title: "Oldest", project: "home", updated: NOW - 5000 }), thread("r1", { status: "running", title: "Busy one", project: "home", updated: NOW - 1000 }), thread("d1", { title: "Finished one", project: "home", updated: NOW - 3000 }),
    thread("bad", { status: "failed", title: "Broke", project: "home", updated: NOW - 4000 }),
    thread("proj", { title: "Real project work", project: "alpha", updated: NOW }), thread("own", { title: "Chief chat", project: "chief", origin: null, updated: NOW }),
    thread("user", { title: "Not delegated", project: "home", origin: { kind: "user" }, updated: NOW }),
  ], projects: [project, home, chiefProject], accounts: [account], now: NOW, canCreate: true, native: true,
  onNewThread: vi.fn(), onNewThreadAny: vi.fn(), onOpenThread: vi.fn(), onTogglePin: vi.fn(),
  resolveLaunch: vi.fn((id: string) => resolveHomeLaunch({ accounts: [account], projects: [project], sessions: [], preferences: { last_selected: "a" } } as never, id, "bypass")),
  commander: { onOpen: vi.fn(), onSend: vi.fn(async () => {}) }, renderThread: (id: string) => <div data-testid="convo">{id}</div>, ...over,
}) as unknown as ComponentProps<typeof HomeView>;

it("Studio header has no mic, camera or plus buttons and no status line", () => {
  render(<HomeView {...base()} />);
  const left = screen.getByRole("complementary", { name: "Master Chief" });
  expect(within(left).queryByRole("button", { name: /Dictate|Message Freddie|Show and tell/i })).toBeNull();
  expect(within(left).queryByText("Freddie")).toBeNull();
  expect(within(left).queryByText(/needs you|running|done/)).toBeNull();
  expect(within(left).queryByRole("button", { name: /Call Freddie/ })).toBeNull();
});

it("Studio header docks a Call button on the halo when calls exist, and Open's label carries no counts", () => {
  const onCall = vi.fn();
  render(<HomeView {...base({ commander: { onOpen: vi.fn(), onSend: vi.fn(async () => {}), onCall } })} />);
  const left = screen.getByRole("complementary", { name: "Master Chief" });
  fireEvent.click(within(left).getByRole("button", { name: "Call Freddie" }));
  expect(onCall).toHaveBeenCalledTimes(1);
  expect(within(left).getByRole("button", { name: "Open Freddie's work" })).toBeTruthy();
});

it("clicking the header opens a History overlay over the mounted dashboard, without navigating or showing tabs", () => {
  const props = base();
  render(<HomeView {...props} />);
  fireEvent.click(screen.getByRole("button", { name: /Open Freddie's work/ }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("History")).toBeTruthy();
  expect(within(dialog).queryAllByRole("tab")).toHaveLength(0);
  expect(screen.getByRole("region", { name: "Home", hidden: true })).toBeTruthy();
  expect(props.commander!.onOpen).not.toHaveBeenCalled();
  expect(props.onOpenThread).not.toHaveBeenCalled();
});

it("History lists only one-off threads in the catch-all project, newest first, with running and failed markers", () => {
  render(<HomeView {...base()} />);
  fireEvent.click(screen.getByRole("button", { name: /Open Freddie's work/ }));
  const list = within(screen.getByRole("dialog")).getByRole("list", { name: "History" });
  expect(within(list).getAllByRole("button").map(b => b.textContent)).toEqual(["Busy one", "Finished one", "Broke", "Oldest"]);
  expect(within(list).getByText("Running")).toBeTruthy();
  expect(within(list).getByText("Failed")).toBeTruthy();
  for (const hidden of ["Real project work", "Chief chat", "Not delegated"]) expect(within(list).queryByText(hidden)).toBeNull();
});

it("History shows a hint naming the expected project when it does not exist", () => {
  render(<HomeView {...base({ projects: [project, chiefProject] })} />);
  fireEvent.click(screen.getByRole("button", { name: /Open Freddie's work/ }));
  expect(within(screen.getByRole("dialog")).getByText(/PERSONAL AGENT HOME/)).toBeTruthy();
});

it("a thread picked in the overlay opens in the thread sheet, not by navigating", () => {
  const props = base();
  render(<HomeView {...props} />);
  fireEvent.click(screen.getByRole("button", { name: /Open Freddie's work/ }));
  fireEvent.click(screen.getByRole("button", { name: "Busy one" }));
  expect(screen.getByTestId("project-sheet-thread")).toBeTruthy();
  expect(within(screen.getByTestId("project-sheet-thread")).getByTestId("convo").textContent).toBe("r1");
  expect(props.onOpenThread).not.toHaveBeenCalled();
  expect(screen.getByRole("region", { name: "Home", hidden: true })).toBeTruthy();
});

it("Escape closes the overlay", async () => {
  render(<HomeView {...base()} />);
  fireEvent.click(screen.getByRole("button", { name: /Open Freddie's work/ }));
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("Studio header has a call button next to the avatar that starts the call without opening the work sheet", () => {
  const onCall = vi.fn();
  render(<HomeView {...base({ commander: { onOpen: vi.fn(), onSend: vi.fn(async () => {}), onCall } })} />);
  const call = screen.getByRole("button", { name: "Call Freddie" });
  expect(call.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(call);
  expect(onCall).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("the header call button shows the active call and returns to it; it is absent when calls are unavailable", () => {
  const { unmount } = render(<HomeView {...base({ commander: { onOpen: vi.fn(), onSend: vi.fn(async () => {}), onCall: vi.fn(), callActive: true } })} />);
  expect(screen.getByRole("button", { name: "Return to call with Freddie" }).getAttribute("aria-pressed")).toBe("true");
  unmount();
  render(<HomeView {...base()} />);
  expect(screen.queryByRole("button", { name: /Call Freddie/ })).toBeNull();
});
