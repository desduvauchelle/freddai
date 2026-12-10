import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AppleMailPanel } from "./AppleMail";
import { createFakeAppleMailApi, type FakeAppleMailOptions } from "../apple-mail-client";

afterEach(cleanup);

const setup = (opts: FakeAppleMailOptions = {}, native = true) => {
  const api = createFakeAppleMailApi(opts);
  render(<AppleMailPanel api={api} native={native} />);
  return api;
};
it("is off by default", async () => {
  const api = setup();
  const sw = await screen.findByRole("switch", { name: "Allow agents to read Apple Mail" });
  await waitFor(() => expect(api.calls).toContain("status"));
  expect(sw.getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByRole("button", { name: "Check access" })).toBeNull();
});

it("turning on calls setEnabled(true) and shows the granted line", async () => {
  const api = setup({ onEnable: { accounts: 3 } });
  const sw = await screen.findByRole("switch", { name: "Allow agents to read Apple Mail" });
  await waitFor(() => expect((sw as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(sw);
  expect(await screen.findByText("Connected. 3 mail accounts available.")).toBeTruthy();
  expect(api.calls).toContain("setEnabled");
  expect(sw.getAttribute("aria-checked")).toBe("true");
});

it("uses the singular for one account", async () => {
  setup({ enabled: true, access: "granted", accounts: 1 });
  expect(await screen.findByText("Connected. 1 mail account available.")).toBeTruthy();
});

it("denied shows the detail and the System Settings hint as an alert", async () => {
  setup({ enabled: true, access: "denied", detail: "Not authorized to send Apple events to Mail." });
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Not authorized to send Apple events to Mail.");
  expect(alert.textContent).toContain("System Settings → Privacy & Security → Automation → Freddai → Mail, then check again.");
});

it("unavailable shows the detail as an alert; unknown says not checked", async () => {
  setup({ enabled: true, access: "unavailable", detail: "Mail is not installed." });
  expect((await screen.findByRole("alert")).textContent).toBe("Mail is not installed.");
  cleanup();
  setup({ enabled: true, access: "unknown" });
  expect(await screen.findByText("Access has not been checked yet.")).toBeTruthy();
});

it("a rejected setEnabled shows the error and leaves the switch off", async () => {
  const api = setup();
  const sw = await screen.findByRole("switch", { name: "Allow agents to read Apple Mail" });
  await waitFor(() => expect((sw as HTMLButtonElement).disabled).toBe(false));
  api.failNext("setEnabled", "osascript timed out");
  fireEvent.click(sw);
  expect((await screen.findByRole("alert")).textContent).toBe("osascript timed out");
  expect(sw.getAttribute("aria-checked")).toBe("false");
});

it("Check access calls checkAccess and updates the line", async () => {
  const api = setup({ enabled: true, access: "denied", detail: "Denied.", onCheck: { access: "granted", detail: null, accounts: 2 } });
  fireEvent.click(await screen.findByRole("button", { name: "Check access" }));
  expect(await screen.findByText("Connected. 2 mail accounts available.")).toBeTruthy();
  expect(api.calls).toContain("checkAccess");
});

it("supported: false disables the switch and explains", async () => {
  setup({ supported: false });
  expect(await screen.findByText("Apple Mail is only available on macOS.")).toBeTruthy();
  expect((screen.getByRole("switch") as HTMLButtonElement).disabled).toBe(true);
});

it("native={false} disables the switch", async () => {
  setup({}, false);
  expect((await screen.findByRole("switch") as HTMLButtonElement).disabled).toBe(true);
});
