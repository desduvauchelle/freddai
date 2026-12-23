import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { empty } from "./types";
import { DesktopApp } from "./DesktopApp";
import { resetDrafts } from "./drafts";
import { homeThreadButton } from "./home-test-helpers";

const bridge = vi.hoisted(() => ({ invoke: vi.fn(), providers: ["claude"] as string[], sessions: [] as Record<string, unknown>[] }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main", onDragDropEvent: async () => () => {} }) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
vi.mock("./use-app-update", () => ({ useAppUpdate: () => ({ state: { state: "idle" } }) }));

const ordinary = { id: "n1", title: "Ordinary thread", project: "p", account: "ac", status: "done", updated: 50, messages: [], pending: null, error: null, transcriptLoaded: true };
const secret = { id: "priv1", title: "Private thread", project: "p", account: "ac", status: "done", updated: 60, messages: [], pending: null, error: null, transcriptLoaded: true, private: true };

function setup({ provider = "claude", sessions = [] as Record<string, unknown>[], launch = () => new Promise<string>(() => {}) as Promise<string> } = {}) {
  localStorage.clear(); resetDrafts();
  bridge.sessions = sessions;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  bridge.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "snapshot_since") return { ...empty, full: true, revision: 1, hostId: "unit-host",
      accounts: [{ id: "ac", name: "Account", provider, color: "#777" }],
      projects: [{ id: "p", name: "Unit project", path: "/unit", color: "#777", policy: "inherit", account: null, last: "ac" }],
      preferences: { ...empty.preferences, last: "ac", last_selected: "ac", new_thread_policy: "last_selected" },
      sessions: bridge.sessions };
    if (command === "launch") return launch();
    if (command === "updater_state") return { state: "idle" };
    return null;
  });
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const launchCall = () => bridge.invoke.mock.calls.find(c => c[0] === "launch");
const openMenu = async () => { fireEvent.keyDown(await screen.findByRole("button", { name: "Thread actions" }), { key: "ArrowDown" }); return screen.findByRole("menu"); };
async function openComposer() {
  render(<DesktopApp />);
  await screen.findAllByText("Unit project");
  fireEvent.click(screen.getByRole("button", { name: "New thread in Unit project" }));
  return screen.findByRole("textbox", { name: "Task prompt" });
}

it("a normal thread's menu offers New private thread", async () => {
  setup({ sessions: [ordinary] });
  render(<DesktopApp />);
  fireEvent.click(await homeThreadButton("Ordinary thread"));
  const menu = await openMenu();
  expect(within(menu).getByRole("menuitem", { name: /New private thread/ })).toBeTruthy();
  expect(within(menu).getByRole("menuitem", { name: /Rename/ })).toBeTruthy();
  expect(within(menu).queryByRole("menuitem", { name: /Discard private thread/ })).toBeNull();
});

it("New private thread opens the composer with private mode on", async () => {
  setup({ sessions: [ordinary] });
  render(<DesktopApp />);
  fireEvent.click(await homeThreadButton("Ordinary thread"));
  fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: /New private thread/ }));
  expect((await screen.findByRole("button", { name: "Private thread" })).getAttribute("aria-pressed")).toBe("true");
});

it("an open private thread shows the Private badge and only Discard private thread", async () => {
  setup({ sessions: [secret], launch: async () => "priv1" });
  const box = await openComposer();
  fireEvent.click(screen.getByRole("button", { name: "Private thread" }));
  fireEvent.change(box, { target: { value: "Hidden plan" } });
  fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
  await waitFor(() => expect(screen.getAllByText("Private").length).toBeGreaterThan(0));
  const menu = await openMenu();
  expect(within(menu).getByRole("menuitem", { name: /Discard private thread/ })).toBeTruthy();
  for (const hidden of [/Pin/, /Rename/, /Schedule recurring/, /Fork/, /Archive/, /Delete/, /Open as page/i, /Open in new window/i, /New private thread/]) expect(within(menu).queryByRole("menuitem", { name: hidden })).toBeNull();
  expect(screen.queryByRole("button", { name: /Pin/ })).toBeNull();
});

it("a private launch sends options.private, no worktree and adds no pending row", async () => {
  setup({ sessions: [ordinary] });
  // Control: an ordinary launch shows its prompt as a pending row on Home.
  const box = await openComposer();
  fireEvent.change(box, { target: { value: "Ordinary prompt" } });
  fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
  await waitFor(() => expect(launchCall()).toBeTruthy());
  expect((launchCall()![1] as { options: { private?: boolean } }).options.private).toBeUndefined();
  await waitFor(() => expect(within(screen.getByRole("region", { name: "Home", hidden: true })).queryAllByText("Ordinary prompt").length).toBeGreaterThan(0));
  cleanup();

  setup({ sessions: [ordinary] });
  const box2 = await openComposer();
  fireEvent.click(screen.getByRole("button", { name: "Private thread" }));
  expect(screen.getByRole("button", { name: "Separate worktree" }).hasAttribute("disabled")).toBe(true);
  fireEvent.change(box2, { target: { value: "Secret prompt" } });
  fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
  await waitFor(() => expect(launchCall()).toBeTruthy());
  const options = (launchCall()![1] as { options: { private?: boolean; worktree?: boolean } }).options;
  expect(options.private).toBe(true);
  expect(options.worktree).toBe(false);
  await act(async () => { await new Promise(r => setTimeout(r, 50)); });
  expect(within(screen.getByRole("region", { name: "Home", hidden: true })).queryAllByText("Secret prompt")).toHaveLength(0);
  expect(localStorage.getItem("freddai.composer-drafts") ?? "").not.toContain("Secret prompt");
});

it("the private toggle is disabled with a reason on an unsupported provider and cannot launch privately", async () => {
  setup({ provider: "gemini" });
  await openComposer();
  const toggle = screen.getByRole("button", { name: "Private thread" });
  expect(toggle.hasAttribute("disabled")).toBe(true);
  expect(toggle.getAttribute("title")).toBe("Private threads are available on Claude, Ollama, OpenRouter and Codex accounts.");
});

it("closing a private thread deletes it once after the grace period, never before the snapshot", async () => {
  setup({ sessions: [secret], launch: async () => "priv1" });
  const box = await openComposer();
  fireEvent.click(screen.getByRole("button", { name: "Private thread" }));
  fireEvent.change(box, { target: { value: "Hidden plan" } });
  fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
  const menu = await openMenu();
  expect(bridge.invoke.mock.calls.filter(c => c[0] === "thread_action")).toHaveLength(0);
  fireEvent.click(within(menu).getByRole("menuitem", { name: /Discard private thread/ }));
  await waitFor(() => expect(bridge.invoke.mock.calls.filter(c => c[0] === "thread_action")).toHaveLength(1));
  expect(bridge.invoke).toHaveBeenCalledWith("thread_action", expect.objectContaining({ session: "priv1", action: "purge" }));
  await act(async () => { await new Promise(r => setTimeout(r, 1300)); });
  expect(bridge.invoke.mock.calls.filter(c => c[0] === "thread_action")).toHaveLength(1);
});

it("closing the open private thread's sheet purges it once, only after the grace period", async () => {
  setup({ sessions: [secret], launch: async () => "priv1" });
  const box = await openComposer();
  fireEvent.click(screen.getByRole("button", { name: "Private thread" }));
  fireEvent.change(box, { target: { value: "Hidden plan" } });
  fireEvent.click(screen.getByRole("button", { name: "Start thread" }));
  await openMenu();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  fireEvent.click(await screen.findByRole("button", { name: "Close" }));
  const purges = () => bridge.invoke.mock.calls.filter(c => c[0] === "thread_action" && (c[1] as { action: string }).action === "purge");
  expect(purges()).toHaveLength(0); // not at once: the grace period protects against a transient empty state
  await waitFor(() => expect(purges()).toHaveLength(1), { timeout: 3000 });
  expect(purges()[0][1]).toMatchObject({ session: "priv1" });
  await act(async () => { await new Promise(r => setTimeout(r, 1300)); });
  expect(purges()).toHaveLength(1);
});

it("the New thread button in the window chrome offers New private thread on right-click", async () => {
  setup({});
  render(<DesktopApp />);
  await screen.findAllByText("Unit project");
  fireEvent.contextMenu(screen.getByRole("button", { name: "New thread" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /New private thread/ }));
  expect((await screen.findByRole("button", { name: "Private thread" })).getAttribute("aria-pressed")).toBe("true");
});
