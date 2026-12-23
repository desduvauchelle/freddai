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
import { ShowAndTellHost, ShowAndTellToaster, ignoreShowAndTellDock } from "./ShowAndTellHost";
import { TitlebarRecording } from "./RecordingCard";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
it("shows a loud banner when the pill window cannot be created", async () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const store = createShowAndTell(vi.fn().mockResolvedValue([]) as never, vi.fn().mockResolvedValue(() => {}) as never);
  render(<><ShowAndTellToaster /><ShowAndTellHost enabled db={{ accounts: [], projects: [], sessions: [], preferences: {} } as never} defaultPermission={"ask" as never} onOpenThread={() => {}} onOpenVoiceSettings={() => {}} store={store} /></>);
  await act(async () => { store.applyState({ id: "w1", phase: "recording", elapsed_s: 0, region: { x: 100, y: 100, width: 300, height: 200, scale: 2 } }); });
  const banner = await screen.findByText(/Floating Stop button unavailable: not allowed/);
  expect(banner.getAttribute("role")).toBe("alert");
  expect(err).toHaveBeenCalledWith("[show-and-tell] pill failed", expect.any(Error));
});

const emptyDb = { accounts: [], projects: [], sessions: [], preferences: {} } as never;
const newStore = () => createShowAndTell(vi.fn().mockResolvedValue([]) as never, vi.fn().mockResolvedValue(() => {}) as never);
const noop = () => {};

it("never creates a toast for processing jobs: they live in the titlebar chip only", async () => {
  const store = newStore();
  render(<><Toaster position="top-right" /><ShowAndTellToaster /><ShowAndTellHost enabled db={emptyDb} defaultPermission={"ask" as never} onOpenThread={noop} onOpenVoiceSettings={noop} store={store} /></>);
  await act(async () => { store.applyState({ id: "j1", phase: "analyzing" }); store.applyState({ id: "j2", phase: "done", session_id: "s2" }); store.applyState({ id: "j3", phase: "error", error: "boom" }); });
  await act(async () => { await new Promise(r => setTimeout(r, 50)); });
  expect(document.querySelector("[data-sonner-toast]")).toBeNull();
  expect(screen.queryByText("Processing show and tell")).toBeNull();
  expect(store.getSnapshot().jobs).toHaveLength(3);
});

it("start errors use the dedicated toaster, below the sheet layer, and not the app toaster", async () => {
  const store = newStore();
  render(<><Toaster position="top-right" /><ShowAndTellToaster /><ShowAndTellHost enabled db={emptyDb} defaultPermission={"ask" as never} onOpenThread={noop} onOpenVoiceSettings={noop} store={store} /></>);
  await act(async () => { store.applyState({ id: "", phase: "error", error: "Shortcut taken" }); });
  const card = await screen.findByRole("alert", { name: "Show and tell could not start" });
  const toaster = card.closest("[data-sonner-toaster]") as HTMLElement;
  expect(toaster.dataset.yPosition).toBe("bottom");
  expect(toaster.dataset.xPosition).toBe("left");
  expect(toaster.style.zIndex).toBe("40");
  expect(document.querySelectorAll("[data-sonner-toast]")).toHaveLength(1);
});

it("keeps the header Stop and Cancel reachable and the modal sheet open while a New thread sheet is open", async () => {
  const store = createShowAndTell(vi.fn().mockResolvedValue([]) as never, vi.fn().mockResolvedValue(() => {}) as never);
  const stop = vi.spyOn(store, "stop").mockResolvedValue(undefined as never);
  const onOpenChange = vi.fn();
  render(<>
    <Toaster position="top-right" />
    <TitlebarRecording enabled store={store} />
    <ShowAndTellHost enabled db={{ accounts: [], projects: [], sessions: [], preferences: {} } as never} defaultPermission={"ask" as never} onOpenThread={() => {}} onOpenVoiceSettings={() => {}} store={store} />
    <Sheet open onOpenChange={onOpenChange}><SheetContent aria-describedby={undefined} onInteractOutside={ignoreShowAndTellDock}><SheetTitle>New thread</SheetTitle></SheetContent></Sheet>
  </>);
  await act(async () => { store.applyState({ id: "w1", phase: "recording", elapsed_s: 0, region: { x: 1, y: 1, width: 300, height: 200, scale: 2 } }); });
  const stopButton = await screen.findByRole("button", { name: /Stop/, hidden: true });
  // The compact recording pill lives in the app header, not in a toast or a separate fixed dock.
  expect(stopButton.closest(".show-and-tell-header-pill")).toBeTruthy();
  expect(document.querySelector(".show-and-tell-dock")).toBeNull();
  expect(screen.getByRole("dialog", { name: "New thread" })).toBeTruthy();
  fireEvent.pointerDown(stopButton); fireEvent.mouseDown(stopButton); fireEvent.focusIn(stopButton);
  fireEvent.click(stopButton);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: "New thread" })).toBeTruthy();
});
