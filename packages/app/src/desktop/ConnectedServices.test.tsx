import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConnectedServicesPanel } from "./ConnectedServices";
import { createFakeConnectorsApi } from "../connectors-client";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
afterEach(() => { cleanup(); vi.useRealTimers(); });

const setup = (opts: Parameters<typeof createFakeConnectorsApi>[0] = {}, native = true) => {
  const api = createFakeConnectorsApi(opts);
  const openExternal = vi.fn(async () => {});
  render(<ConnectedServicesPanel api={api} native={native} openExternal={openExternal} pollMs={20} />);
  return { api, openExternal };
};

it("unconfigured: shows the key input; saving calls setCredential and shows Key verified", async () => {
  const { api } = setup({ configured: false });
  const input = await screen.findByPlaceholderText("Paste your API key");
  expect(screen.queryByText("Nothing connected yet.")).toBeNull();
  fireEvent.change(input, { target: { value: " k-123 " } });
  fireEvent.click(screen.getByRole("button", { name: "Save key" }));
  expect(await screen.findByText("Key verified")).toBeTruthy();
  expect(api.calls).toContain("setCredential");
  expect(screen.getByText("Nothing connected yet.")).toBeTruthy();
});

it("connect flow: opens the link, shows waiting, then lists the service as Connected", async () => {
  const { api, openExternal } = setup();
  fireEvent.click(await screen.findByRole("button", { name: "Connect Gmail" }));
  await waitFor(() => expect(openExternal).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/connect\.example\/gmail\//)));
  expect(await screen.findByText("Waiting for sign-in…")).toBeTruthy();
  api.complete("fake-1");
  expect(await screen.findByText("you@example.com")).toBeTruthy();
  expect(screen.getAllByText("Connected").length).toBeGreaterThan(0);
  await waitFor(() => expect(screen.queryByText("Waiting for sign-in…")).toBeNull());
});

it("shows a failed sign-in verbatim on the row", async () => {
  const { api } = setup();
  fireEvent.click(await screen.findByRole("button", { name: "Connect Slack" }));
  await screen.findByText("Waiting for sign-in…");
  api.fail("fake-1", "access denied by user");
  await waitFor(() => expect(screen.getAllByRole("alert").some(a => a.textContent === "access denied by user")).toBe(true));
});

it("times out with the 3 minute message", async () => {
  let now = 1_000;
  const api = createFakeConnectorsApi();
  render(<ConnectedServicesPanel api={api} native openExternal={async () => {}} pollMs={20} clock={() => now} />);
  fireEvent.click(await screen.findByRole("button", { name: "Connect Gmail" }));
  await screen.findByText("Waiting for sign-in…");
  now += 200_000;
  expect(await screen.findByText("No sign-in completed after 3 minutes. Try Connect again.")).toBeTruthy();
});

it("renders the host error text verbatim in an alert", async () => {
  const msg = "Composio rejected the key: HTTP 401 invalid api key";
  const { api } = setup({ configured: false });
  api.failNext("setCredential", msg);
  fireEvent.change(await screen.findByPlaceholderText("Paste your API key"), { target: { value: "bad" } });
  fireEvent.click(screen.getByRole("button", { name: "Save key" }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(msg));
});

it("shows status.error from the host", async () => {
  setup({ configured: true, verified: false, error: "key rejected (401)" });
  await waitFor(() => expect(screen.getAllByRole("alert").some(a => a.textContent === "key rejected (401)")).toBe(true));
  expect(screen.queryByText("Key verified")).toBeNull();
});

it("provider None hides the key and toolkit sections", async () => {
  setup();
  await screen.findByPlaceholderText("Paste your API key");
  fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "none" } });
  expect(await screen.findByText("No connector provider. Agent threads get no external service tools.")).toBeTruthy();
  expect(screen.queryByPlaceholderText("Paste your API key")).toBeNull();
  expect(screen.queryByRole("button", { name: "Connect Gmail" })).toBeNull();
});

it("disconnects a service and removes the key", async () => {
  const { api } = setup({ services: [{ id: "c1", provider: "Composio", toolkit: "gmail", label: "Gmail", account: "a@x.com", status: "active", connectedAt: null, lastError: null }] });
  expect(await screen.findByText("a@x.com")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Disconnect Gmail" }));
  expect(await screen.findByText("Nothing connected yet.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
  await waitFor(() => expect(api.calls).toContain("setCredential"));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Remove key" })).toBeNull());
});

it("get-a-key link opens composio.dev", async () => {
  const { openExternal } = setup({ configured: false });
  fireEvent.click(await screen.findByRole("button", { name: "Get a free key at composio.dev" }));
  expect(openExternal).toHaveBeenCalledWith("https://composio.dev");
});

it("non-native renders the muted line only and never calls the host", async () => {
  const { api } = setup({}, false);
  expect(screen.getByText("Connected services")).toBeTruthy();
  expect(screen.getByText("Connected services are managed from the desktop app.")).toBeTruthy();
  expect(screen.queryByLabelText("Provider")).toBeNull();
  await act(async () => { await Promise.resolve(); });
  expect(api.calls).toEqual([]);
});
