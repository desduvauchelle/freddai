import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DesktopApp } from "./DesktopApp";

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => false, invoke: vi.fn(async () => null) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
beforeEach(() => {
  localStorage.clear(); localStorage.setItem('freddai.home.layout', 'classic');
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it.each(["button", "shortcut"])("Dashboard is reachable after Settings via %s", async navigation => {
  render(<DesktopApp />);
  fireEvent.keyDown(window, { key: ",", ctrlKey: true });
  expect(screen.getByRole("navigation", { name: "Settings sections" })).toBeTruthy();
  if (navigation === "button") {
    fireEvent.click(screen.getByRole("button", { name: "Back to threads" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Dashboard" })[0]);
  }
  else fireEvent.keyDown(window, { key: "1", ctrlKey: true });
  expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
  expect(screen.getByRole("region", { name: "Home" })).toBeTruthy();
});
it("merges accounts usage and model configuration into the Agents & accounts page", () => {
  render(<DesktopApp />);
  fireEvent.keyDown(window, { key: ",", ctrlKey: true });
  const nav = screen.getByRole("navigation", { name: "Settings sections" });
  expect(nav.textContent).toContain("Agents & accounts");
  expect(nav.textContent).not.toContain("Model configuration");
  expect(nav.textContent).not.toContain("Accounts & usage");
  const headings = screen.getAllByRole("heading", { level: 2 }).map(h => h.textContent);
  expect(headings.indexOf("Set up agents & accounts")).toBeGreaterThanOrEqual(0);
  expect(headings.indexOf("Accounts & usage")).toBeGreaterThan(headings.indexOf("Set up agents & accounts"));
  expect(headings.indexOf("Model configuration")).toBeGreaterThan(headings.indexOf("Accounts & usage"));
  expect(screen.getByText("Agents, accounts, usage limits and which models Smart, Normal and Fast use.")).toBeTruthy();
  expect(screen.queryByText(/Shortcuts never approve/)).toBeNull();
});
