import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestState, TEST_NOW } from "../overview/test-state";
import type { Source } from "../types";
import { createFakeConnectorsApi, type AppleMailAccount } from "./connectors-client";
import { SourcesTab } from "./SourcesTab";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
let platform = "MacIntel";
beforeEach(() => { platform = "MacIntel"; vi.spyOn(navigator, "platform", "get").mockImplementation(() => platform); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const noop = () => {};

type Api = ReturnType<typeof createFakeConnectorsApi>;
let lastSources: Source[] = [];
function Host({ api }: { api: Api }) {
  const base = makeTestState();
  const [sources, setSources] = useState<Source[]>(base.items.sources);
  lastSources = sources;
  return <SourcesTab state={{ ...base, items: { ...base.items, sources } }} now={TEST_NOW} api={api} onSourcesChange={setSources} onWorkspaceAction={noop} openExternal={() => {}} />;
}
const WORK: AppleMailAccount = { id: "a1b2c3d4e5f6a1b2", name: "Work", email: "me@work.com", enabled: false };
const HOME: AppleMailAccount = { id: "0f9e8d7c6b5a0f9e", name: "iCloud", email: "me@icloud.com", enabled: false };
const dialog = () => screen.getByTestId("add-source-dialog");
const box = (email: string) => screen.getByRole("checkbox", { name: `Use ${email} in Scout` }) as HTMLInputElement;
const mailSource = () => lastSources.find(s => s.serviceId?.startsWith("applemail-") && !s.removed);

async function openMail(api: Api) {
  render(<Host api={api} />);
  fireEvent.click(screen.getByRole("button", { name: /Add source/ }));
  await waitFor(() => expect((screen.getByRole("radio", { name: /Apple Mail/ }) as HTMLInputElement).checked).toBe(true));
  fireEvent.click(within(dialog()).getByRole("button", { name: "Apple Mail" }));
}

describe("Apple Mail provider", () => {
  it("shows the option on a Mac, between Gmail app password and your own Google app, and hides it elsewhere", async () => {
    render(<Host api={createFakeConnectorsApi({ provider: "composio" })} />);
    fireEvent.click(screen.getByRole("button", { name: /Add source/ }));
    await waitFor(() => expect((screen.getByRole("radio", { name: /Composio/ }) as HTMLInputElement).checked).toBe(true));
    const names = () => screen.getAllByRole("radio").map(r => r.parentElement!.querySelector(".srcs-name")!.textContent);
    expect(names()).toEqual(["Gmail app password", "Apple Mail", "Your own Google app", "Composio", "Off"]);
    expect(screen.getByText("Uses the accounts already set up in the Mail app on this Mac. Nothing to sign in to.")).toBeTruthy();
    cleanup();
    platform = "Win32";
    render(<Host api={createFakeConnectorsApi({ provider: "composio" })} />);
    fireEvent.click(screen.getByRole("button", { name: /Add source/ }));
    await waitFor(() => expect((screen.getByRole("radio", { name: /Composio/ }) as HTMLInputElement).checked).toBe(true));
    expect(names()).toEqual(["Gmail app password", "Your own Google app", "Composio", "Off"]);
  });

  it("selecting it calls connectors_set_provider with apple_mail", async () => {
    const api = createFakeConnectorsApi({ provider: "composio", appleMailAccounts: [WORK] });
    const spy = vi.spyOn(api, "setProvider");
    render(<Host api={api} />);
    fireEvent.click(screen.getByRole("button", { name: /Add source/ }));
    await waitFor(() => expect((screen.getByRole("radio", { name: /Composio/ }) as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("radio", { name: /Apple Mail/ }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("apple_mail"));
    fireEvent.click(await within(dialog()).findByRole("button", { name: "Apple Mail" }));
    expect(await screen.findByRole("checkbox", { name: "Use me@work.com in Scout" })).toBeTruthy();
  });

  it("shows a loading state first, then lists the Mail accounts with the limits note", async () => {
    const api = createFakeConnectorsApi({ provider: "apple_mail", appleMailAccounts: [WORK, { ...HOME, enabled: true }] });
    let release: () => void = () => {};
    const real = api.appleMailAccounts.bind(api);
    vi.spyOn(api, "appleMailAccounts").mockImplementation(async () => { await new Promise<void>(r => { release = r; }); return real(); });
    await openMail(api);
    expect((await screen.findByTestId("apple-mail-loading")).textContent).toContain("macOS may ask whether Scout can control Mail");
    release();
    expect(await screen.findByText("me@work.com")).toBeTruthy();
    expect(screen.getByText("iCloud")).toBeTruthy();
    expect(box("me@work.com").checked).toBe(false);
    expect(box("me@icloud.com").checked).toBe(true);
    expect(screen.queryByTestId("apple-mail-loading")).toBeNull();
    expect(dialog().textContent).toContain("Mail opens in the background");
    expect(dialog().textContent).toContain("sent as plain text");
    expect(dialog().textContent).toContain("labels are not available");
  });

  it("enabling sends the exact JSON and the mailbox becomes a svc- source; disabling removes it", async () => {
    const api = createFakeConnectorsApi({ provider: "apple_mail", appleMailAccounts: [WORK] });
    const spy = vi.spyOn(api, "setCredential");
    await openMail(api);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Use me@work.com in Scout" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith(JSON.stringify({ account: WORK.id, enabled: true })));
    await waitFor(() => expect(mailSource()).toBeTruthy());
    const svc = (await api.status()).services[0]!;
    expect(svc.id).toMatch(/^applemail-[0-9a-f]{12}$/);
    expect(mailSource()!.id).toBe(`svc-${svc.id}`);
    await waitFor(() => expect(box("me@work.com").disabled).toBe(false));
    expect(box("me@work.com").checked).toBe(true);
    fireEvent.click(box("me@work.com"));
    await waitFor(() => expect(spy).toHaveBeenLastCalledWith(JSON.stringify({ account: WORK.id, enabled: false })));
    await waitFor(() => expect(mailSource()).toBeUndefined());
    expect((await api.status()).services).toEqual([]);
  });

  it("shows a pending state per row and blocks a double click", async () => {
    const api = createFakeConnectorsApi({ provider: "apple_mail", appleMailAccounts: [WORK, HOME] });
    let release: () => void = () => {};
    const real = api.setCredential.bind(api);
    const spy = vi.spyOn(api, "setCredential").mockImplementation(async v => { await new Promise<void>(r => { release = r; }); return real(v); });
    await openMail(api);
    await screen.findByRole("checkbox", { name: "Use me@work.com in Scout" });
    fireEvent.click(box("me@work.com"));
    await waitFor(() => expect(box("me@work.com").disabled).toBe(true));
    expect(box("me@icloud.com").disabled).toBe(false);
    expect(screen.getByText(/Saving/)).toBeTruthy();
    fireEvent.click(box("me@work.com"));
    expect(spy).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(box("me@work.com").disabled).toBe(false));
  });

  it("a failed toggle restores the previous state and shows the backend error verbatim", async () => {
    const api = createFakeConnectorsApi({ provider: "apple_mail", appleMailAccounts: [WORK] });
    const msg = "apple_mail: Mail did not answer in time";
    vi.spyOn(api, "setCredential").mockRejectedValue(new Error(msg));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await openMail(api);
    await screen.findByRole("checkbox", { name: "Use me@work.com in Scout" });
    fireEvent.click(box("me@work.com"));
    const alert = await screen.findByText(msg);
    expect(alert.getAttribute("role")).toBe("alert");
    expect(box("me@work.com").checked).toBe(false);
    expect(box("me@work.com").disabled).toBe(false);
    expect(mailSource()).toBeUndefined();
  });

  it("permission denied shows the backend text verbatim, a hint, and Try again reloads", async () => {
    const msg = "apple_mail: not authorized to send Apple events to Mail. Scout is not allowed to control Mail. Allow it in System Settings → Privacy & Security → Automation → Scout → Mail.";
    const api = createFakeConnectorsApi({ provider: "apple_mail", appleMailAccounts: [WORK], appleMailError: msg });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await openMail(api);
    const alert = await screen.findByText(msg);
    expect(alert.getAttribute("role")).toBe("alert");
    expect(screen.getByTestId("apple-mail-hint").textContent).toContain("Privacy & Security → Automation");
    api.failAppleMailAccounts(null);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("checkbox", { name: "Use me@work.com in Scout" })).toBeTruthy();
    expect(screen.queryByText(msg)).toBeNull();
  });

  it("a timeout shows its text and Try again but no permission hint", async () => {
    const msg = "apple_mail: Mail did not answer within 30 seconds";
    const api = createFakeConnectorsApi({ provider: "apple_mail", appleMailAccounts: [WORK], appleMailError: msg });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await openMail(api);
    expect((await screen.findByText(msg)).getAttribute("role")).toBe("alert");
    expect(screen.queryByTestId("apple-mail-hint")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("an empty list says how to add an account, and Reload accounts re-runs the list", async () => {
    const api = createFakeConnectorsApi({ provider: "apple_mail", appleMailAccounts: [] });
    const spy = vi.spyOn(api, "appleMailAccounts");
    await openMail(api);
    expect(await screen.findByText("No accounts found in Mail. Add one in System Settings → Internet Accounts, then reload.")).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(1);
    api.setAppleMailAccounts([WORK]);
    fireEvent.click(screen.getByRole("button", { name: "Reload accounts" }));
    expect(await screen.findByRole("checkbox", { name: "Use me@work.com in Scout" })).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
