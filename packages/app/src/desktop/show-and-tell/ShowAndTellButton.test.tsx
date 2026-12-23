import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
import { TooltipProvider } from "@freddai/ui/components/tooltip";
import { createShowAndTell } from "./showAndTell";
import { ShowAndTellButton } from "./ShowAndTellButton";

afterEach(() => { cleanup(); });
it("opens an Entire Screen / Zone / App choice and starts in the chosen mode", async () => {
  const call = vi.fn().mockResolvedValue({ id: "w1" });
  const store = createShowAndTell(call as never, vi.fn() as never);
  render(<ShowAndTellButton origin={{ project: "p1" }} store={store} />);
  const trigger = screen.getByRole("button", { name: "Show and tell" });
  expect(call).not.toHaveBeenCalled();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const items = await screen.findAllByRole("menuitem");
  expect(items.map(i => i.textContent)).toEqual(["Entire ScreenRecord a whole display", "ZoneDrag a region of the screen", "AppClick an app window to record it"]);
  await userEvent.click(screen.getByRole("menuitem", { name: /Entire Screen/ }));
  expect(call).toHaveBeenCalledWith("show_and_tell_start", { origin: { project: "p1" }, mode: "screen" });
  expect(store.getSnapshot().walk).toMatchObject({ mode: "screen" });
});
it("shows custom item labels and a custom icon when asked", async () => {
  const call = vi.fn().mockResolvedValue({ id: "w1" });
  const store = createShowAndTell(call as never, vi.fn() as never);
  render(<ShowAndTellButton origin={{ project: "p1" }} store={store} itemLabels={{ screen: "Record Entire Screen", zone: "Record Zone", app: "Record App" }} />);
  fireEvent.keyDown(screen.getByRole("button", { name: "Show and tell" }), { key: "ArrowDown" });
  expect((await screen.findAllByRole("menuitem")).map(i => i.querySelector("strong")?.textContent)).toEqual(["Record Entire Screen", "Record Zone", "Record App"]);
  await userEvent.click(screen.getByRole("menuitem", { name: /Record Zone/ }));
  expect(call).toHaveBeenCalledWith("show_and_tell_start", { origin: { project: "p1" }, mode: "zone" });
});
it("Esc closes the choice without starting", async () => {
  const call = vi.fn();
  const store = createShowAndTell(call as never, vi.fn() as never);
  render(<ShowAndTellButton store={store} />);
  fireEvent.keyDown(screen.getByRole("button", { name: "Show and tell" }), { key: "ArrowDown" });
  await screen.findAllByRole("menuitem");
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("menuitem")).toBeNull();
  expect(call).not.toHaveBeenCalled();
});
it("becomes an enabled stop control while recording", async () => {
  const call = vi.fn().mockResolvedValue({ id: "w1", duration_s: 3 });
  const store = createShowAndTell(call as never, vi.fn() as never);
  store.applyState({ id: "w1", phase: "recording" });
  render(<ShowAndTellButton store={store} />);
  const stop = screen.getByRole("button", { name: "Stop show and tell" }) as HTMLButtonElement;
  expect(stop.disabled).toBe(false);
  await userEvent.click(stop);
  expect(call).toHaveBeenCalledWith("show_and_tell_stop", { id: "w1" });
});
it("stays enabled and can start a show and tell while an earlier one is analyzing", async () => {
  const call = vi.fn().mockResolvedValue({ id: "w2" });
  const store = createShowAndTell(call as never, vi.fn() as never);
  store.applyState({ id: "w1", phase: "analyzing" });
  render(<ShowAndTellButton store={store} />);
  const trigger = screen.getByRole("button", { name: "Show and tell" }) as HTMLButtonElement;
  expect(trigger.disabled).toBe(false);
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  await userEvent.click(await screen.findByRole("menuitem", { name: /Zone/ }));
  expect(call).toHaveBeenCalledWith("show_and_tell_start", { origin: null, mode: "zone" });
});
it.each(["selecting", "stopped"] as const)("is a plain disabled button while a capture is %s", phase => {
  const store = createShowAndTell(vi.fn() as never, vi.fn() as never);
  store.applyState({ id: "w1", phase });
  render(<ShowAndTellButton store={store} />);
  expect((screen.getByRole("button", { name: "Show and tell" }) as HTMLButtonElement).disabled).toBe(true);
});
it("opens the Entire Screen / Zone / App choice when a tooltip is set (title-bar button)", async () => {
  const store = createShowAndTell(vi.fn() as never, vi.fn() as never);
  render(<TooltipProvider><ShowAndTellButton store={store} tooltip="Record a show and tell" /></TooltipProvider>);
  const trigger = screen.getByRole("button", { name: "Show and tell" });
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  expect((await screen.findAllByRole("menuitem")).map(i => i.querySelector("strong")?.textContent)).toEqual(["Entire Screen", "Zone", "App"]);
});
it("keeps the stop tooltip trigger while recording with a tooltip", async () => {
  const call = vi.fn().mockResolvedValue({ id: "w1", duration_s: 3 });
  const store = createShowAndTell(call as never, vi.fn() as never);
  store.applyState({ id: "w1", phase: "recording" });
  render(<TooltipProvider><ShowAndTellButton store={store} tooltip="Record a show and tell" /></TooltipProvider>);
  await userEvent.click(screen.getByRole("button", { name: "Stop show and tell" }));
  expect(call).toHaveBeenCalledWith("show_and_tell_stop", { id: "w1" });
});
it("only the button whose origin is recording becomes stop; others stay idle and disabled", () => {
  const store = createShowAndTell(vi.fn() as never, vi.fn() as never);
  store.applyState({ id: "w1", phase: "recording" });
  store.seed({ id: "w1", startedAt: 1, origin: { project: "p1" } });
  render(<><ShowAndTellButton origin={{ project: "p1" }} label="Show and tell for P1" store={store} /><ShowAndTellButton origin={{ project: "p2" }} label="Show and tell for P2" store={store} /><ShowAndTellButton store={store} label="Show and tell global" /></>);
  expect((screen.getByRole("button", { name: "Stop show and tell for p1" }) as HTMLButtonElement).disabled).toBe(false);
  const other = screen.getByRole("button", { name: "Show and tell for P2" }) as HTMLButtonElement;
  expect(other.disabled).toBe(true);
  expect(other.title).toBe("A show and tell is already recording");
  expect((screen.getByRole("button", { name: "Show and tell global" }) as HTMLButtonElement).disabled).toBe(true);
  expect(document.querySelectorAll('[data-recording="true"]').length).toBe(1);
});
