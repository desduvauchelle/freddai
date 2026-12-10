import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ToastHost } from "./ToastHost";
import { DURATION_MS, type AppNotification } from "./notifications";

const toast = (o: Partial<AppNotification> = {}): AppNotification => ({ id: "n1", kind: "threadDone", title: "Build", body: "Finished", threadId: "t1", at: 1, ...o });
beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("renders title and body", () => {
  render(<ToastHost toasts={[toast()]} duration="normal" onDismiss={vi.fn()} onOpen={vi.fn()} />);
  expect(screen.getByText("Build")).toBeTruthy();
  expect(screen.getByText("Finished")).toBeTruthy();
  expect(screen.getByRole("status")).toBeTruthy();
});
it("auto-dismisses after the duration", () => {
  const onDismiss = vi.fn();
  render(<ToastHost toasts={[toast()]} duration="normal" onDismiss={onDismiss} onOpen={vi.fn()} />);
  act(() => { vi.advanceTimersByTime(DURATION_MS.normal! - 1); });
  expect(onDismiss).not.toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(2); });
  expect(onDismiss).toHaveBeenCalledWith("n1");
});
it("sticky never auto-dismisses", () => {
  const onDismiss = vi.fn();
  render(<ToastHost toasts={[toast()]} duration="sticky" onDismiss={onDismiss} onOpen={vi.fn()} />);
  act(() => { vi.advanceTimersByTime(10 * 60 * 1000); });
  expect(onDismiss).not.toHaveBeenCalled();
});
it("hover pauses the timer", () => {
  const onDismiss = vi.fn();
  render(<ToastHost toasts={[toast()]} duration="short" onDismiss={onDismiss} onOpen={vi.fn()} />);
  fireEvent.mouseEnter(screen.getByTestId("app-toast"));
  act(() => { vi.advanceTimersByTime(DURATION_MS.short! * 3); });
  expect(onDismiss).not.toHaveBeenCalled();
  fireEvent.mouseLeave(screen.getByTestId("app-toast"));
  act(() => { vi.advanceTimersByTime(DURATION_MS.short! + 1); });
  expect(onDismiss).toHaveBeenCalledWith("n1");
});
it("clicking the card opens the thread and dismisses", () => {
  const onDismiss = vi.fn(), onOpen = vi.fn();
  render(<ToastHost toasts={[toast()]} duration="normal" onDismiss={onDismiss} onOpen={onOpen} />);
  fireEvent.click(screen.getByText("Build"));
  expect(onOpen).toHaveBeenCalledWith("t1");
  expect(onDismiss).toHaveBeenCalledWith("n1");
});
it("X dismisses only", () => {
  const onDismiss = vi.fn(), onOpen = vi.fn();
  render(<ToastHost toasts={[toast()]} duration="normal" onDismiss={onDismiss} onOpen={onOpen} />);
  fireEvent.click(screen.getByLabelText("Dismiss notification"));
  expect(onDismiss).toHaveBeenCalledTimes(1);
  expect(onOpen).not.toHaveBeenCalled();
});
