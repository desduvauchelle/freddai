import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { UpdateSettings } from "./UpdateSettings";

afterEach(cleanup);

it("offers Check for updates, wired to the updater, and shows its status", () => {
  const check = vi.fn();
  render(<UpdateSettings native update={{ state: { state: "idle" }, notice: "Freddai is up to date.", check }} />);
  fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
  expect(check).toHaveBeenCalled();
  expect(screen.getByRole("status").textContent).toBe("Freddai is up to date.");
});

it("disables the check while one is running and offers the install action when an update is available", () => {
  const run = vi.fn();
  const { rerender } = render(<UpdateSettings native update={{ state: { state: "checking" } }} />);
  expect((screen.getByRole("button", { name: "Check for updates" }) as HTMLButtonElement).disabled).toBe(true);
  rerender(<UpdateSettings native update={{ state: { state: "available", version: "2.0.0", manual: false }, run }} />);
  fireEvent.click(screen.getByRole("button", { name: "Update & restart" }));
  expect(run).toHaveBeenCalledWith("install");
});
