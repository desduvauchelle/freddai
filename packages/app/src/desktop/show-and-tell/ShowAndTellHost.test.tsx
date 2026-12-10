import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Sheet, SheetContent, SheetTitle } from "@freddai/ui/components/sheet";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: class { static getByLabel = vi.fn().mockResolvedValue(null); constructor() { throw new Error("not allowed: webview.create_webview_window"); } },
}));
import { createShowAndTell } from "./showAndTell";
import { Toaster } from "@freddai/ui/components/sonner";
import { ShowAndTellHost, ignoreShowAndTellDock } from "./ShowAndTellHost";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
it("shows the recording card and a loud banner when the pill window cannot be created", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const store = createShowAndTell(vi.fn().mockResolvedValue([]) as never, vi.fn().mockResolvedValue(() => {}) as never);
  render(<><Toaster position="bottom-left" /><ShowAndTellHost enabled db={{ accounts: [], projects: [], sessions: [], preferences: {} } as never} defaultPermission={"ask" as never} onOpenThread={() => {}} onOpenVoiceSettings={() => {}} store={store} /></>);
  await act(async () => { store.applyState({ id: "w1", phase: "recording", elapsed_s: 0, region: { x: 100, y: 100, width: 300, height: 200, scale: 2 } }); });
  expect(await screen.findByText("Recording show and tell")).toBeTruthy();
  const banner = await screen.findByText(/Floating Stop button unavailable: not allowed/);
  expect(banner.getAttribute("role")).toBe("alert");
  expect(err).toHaveBeenCalledWith("[show-and-tell] pill failed", expect.any(Error));
});

it("renders one progress card per job and dismissing one leaves the other", async () => {
  const store = createShowAndTell(vi.fn().mockResolvedValue([]) as never, vi.fn().mockResolvedValue(() => {}) as never);
  render(<><Toaster position="bottom-left" /><ShowAndTellHost enabled db={{ accounts: [], projects: [], sessions: [], preferences: {} } as never} defaultPermission={"ask" as never} onOpenThread={() => {}} onOpenVoiceSettings={() => {}} store={store} /></>);
  await act(async () => { store.applyState({ id: "j1", phase: "analyzing" }); store.applyState({ id: "j2", phase: "done", session_id: "s2" }); });
  await waitFor(() => expect(screen.getAllByRole("status", { name: /Show and tell (progress|processed)/ })).toHaveLength(2));
  expect(screen.getByText("Processing show and tell")).toBeTruthy();
  await act(async () => { screen.getByRole("button", { name: "Dismiss" }).click(); });
  expect(screen.getByText("Processing show and tell")).toBeTruthy();
  expect(screen.queryByText("Show and tell processed")).toBeNull();
  expect(store.getSnapshot().jobs.map(j => j.id)).toEqual(["j1"]);
});

it("finished state shows the thread card, follows the thread's title, and opens it on click", async () => {
  const store = createShowAndTell(vi.fn().mockResolvedValue([]) as never, vi.fn().mockResolvedValue(() => {}) as never);
  const onOpenThread = vi.fn();
  const session = (title: string) => ({ id: "s2", title, project: "p1", status: "running", error: null, pending: null });
  const projects = [{ id: "p1", name: "Freddai" }];
  const ui = (title: string) => <><Toaster position="bottom-left" /><ShowAndTellHost enabled db={{ accounts: [], projects, sessions: [session(title)], preferences: {} } as never} defaultPermission={"ask" as never} onOpenThread={onOpenThread} onOpenVoiceSettings={() => {}} store={store} /></>;
  const { rerender } = render(ui("Show and tell — 2026-12-10 11:03 — region…"));
  await act(async () => { store.applyState({ id: "j2", phase: "done", session_id: "s2" }); });
  expect(await screen.findByText("Show and tell processed")).toBeTruthy();
  expect(screen.getByText("Show and tell — 2026-12-10 11:03 — region…")).toBeTruthy();
  expect(screen.getByText("Freddai")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Open thread" })).toBeNull();
  // The auto-title arrives after the first turn: the same card updates in place.
  rerender(ui("Fix composer attachment overflow"));
  expect(await screen.findByText("Fix composer attachment overflow")).toBeTruthy();
  await act(async () => { screen.getByRole("button", { name: "Open thread: Fix composer attachment overflow" }).click(); });
  expect(onOpenThread).toHaveBeenCalledWith("s2");
  expect(store.getSnapshot().jobs).toEqual([]);
});

it("keeps Stop and Cancel reachable and the modal sheet open while a New thread sheet is open", async () => {
  const store = createShowAndTell(vi.fn().mockResolvedValue([]) as never, vi.fn().mockResolvedValue(() => {}) as never);
  const stop = vi.spyOn(store, "stop").mockResolvedValue(undefined as never);
  const onOpenChange = vi.fn();
  render(<>
    <Toaster position="bottom-left" />
    <ShowAndTellHost enabled db={{ accounts: [], projects: [], sessions: [], preferences: {} } as never} defaultPermission={"ask" as never} onOpenThread={() => {}} onOpenVoiceSettings={() => {}} store={store} />
    <Sheet open onOpenChange={onOpenChange}><SheetContent aria-describedby={undefined} onInteractOutside={ignoreShowAndTellDock}><SheetTitle>New thread</SheetTitle></SheetContent></Sheet>
  </>);
  await act(async () => { store.applyState({ id: "w1", phase: "recording", elapsed_s: 0, region: { x: 1, y: 1, width: 300, height: 200, scale: 2 } }); });
  const stopButton = await screen.findByRole("button", { name: /Stop/, hidden: true });
  // The card is rendered inside the shared sonner Toaster (bottom-left), not a separate fixed dock.
  expect(stopButton.closest("[data-sonner-toaster]")).toBeTruthy();
  expect(document.querySelector(".show-and-tell-dock")).toBeNull();
  expect(screen.getByRole("dialog", { name: "New thread" })).toBeTruthy();
  fireEvent.pointerDown(stopButton); fireEvent.mouseDown(stopButton); fireEvent.focusIn(stopButton);
  fireEvent.click(stopButton);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: "New thread" })).toBeTruthy();
});
