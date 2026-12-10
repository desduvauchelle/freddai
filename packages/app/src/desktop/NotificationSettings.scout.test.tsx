import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { NotificationSettings } from "./NotificationSettings";
import { DEFAULT_NOTIFICATION_SETTINGS } from "./notifications/notifications";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => true }));
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  vi.mocked(invoke).mockImplementation(async (command: string, args?: any) =>
    command === "notifications_settings" ? { ...DEFAULT_NOTIFICATION_SETTINGS }
    : command === "notifications_set_settings" ? args.settings : undefined);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const SCOUT = [
  ["Emails waiting for your approval", "scoutApprovalWaiting", true],
  ["An action failed", "scoutActionFailed", true],
  ["Checking mail failed", "scoutInflowFailed", true],
  ["An email account needs reconnecting", "scoutSourceDisconnected", true],
  ["Automatic buckets handled mail", "scoutAutoHandled", false],
  ["A bucket's Notify me step", "scoutBucketNotify", true],
] as const;

it("shows the six Scout toggles in their own section with the stored state", async () => {
  render(<NotificationSettings />);
  const group = await screen.findByRole("group", { name: "Scout" });
  expect(within(group).getAllByRole("switch")).toHaveLength(6);
  for (const [label, , on] of SCOUT) await waitFor(() => expect(within(group).getByRole("switch", { name: label }).getAttribute("aria-checked")).toBe(String(on)));
  // They are not repeated under "Notify me about".
  expect(screen.getAllByRole("switch", { name: "An action failed" })).toHaveLength(1);
});

it("saves a toggled Scout kind", async () => {
  render(<NotificationSettings />);
  const group = await screen.findByRole("group", { name: "Scout" });
  await waitFor(() => expect(within(group).getByRole("switch", { name: "Automatic buckets handled mail" }).getAttribute("aria-checked")).toBe("false"));
  fireEvent.click(within(group).getByRole("switch", { name: "Automatic buckets handled mail" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_set_settings", { settings: expect.objectContaining({ scoutAutoHandled: true, scoutActionFailed: true }) }));
  fireEvent.click(within(group).getByRole("switch", { name: "An action failed" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("notifications_set_settings", { settings: expect.objectContaining({ scoutActionFailed: false }) }));
});
