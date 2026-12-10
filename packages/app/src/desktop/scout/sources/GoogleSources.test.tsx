import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeGoogle, fakeGoogleAccount, type FakeGoogle } from "../../../google-fake";
import { makeTestState, TEST_NOW } from "../overview/test-state";
import type { Source } from "../types";
import { createFakeConnectorsApi, PROVIDERS } from "./connectors-client";
import { SourcesTab } from "./SourcesTab";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(() => { cleanup(); });
const noop = () => {};

type Api = ReturnType<typeof createFakeConnectorsApi>;
let lastSources: Source[] = [];
function Host({ api, google, openExternal }: { api: Api; google: FakeGoogle; openExternal?: (u: string) => void }) {
  const base = makeTestState();
  const [sources, setSources] = useState<Source[]>(base.items.sources);
  lastSources = sources;
  return <SourcesTab state={{ ...base, items: { ...base.items, sources } }} now={TEST_NOW} api={api} googleCommand={google.command} onSourcesChange={setSources} onWorkspaceAction={noop} openExternal={openExternal} />;
}
const dialog = () => screen.getByTestId("add-source-dialog");
const MAIL = "me@gmail.com";
const SVC_ID = `google-${MAIL}`;
function setup(opts: { clientId?: string | null; accounts?: ReturnType<typeof fakeGoogleAccount>[]; provider?: string } = {}) {
  const google = createFakeGoogle({ clientId: opts.clientId === undefined ? "abc.apps.googleusercontent.com" : opts.clientId, accounts: opts.accounts });
  const api = createFakeConnectorsApi({ provider: opts.provider ?? "google", google });
  const opened: string[] = [];
  render(<Host api={api} google={google} openExternal={u => { opened.push(u); }} />);
  return { api, google, opened };
}
async function openGoogle() {
  fireEvent.click(screen.getByRole("button", { name: /Add source/ }));
  fireEvent.click(within(dialog()).getByRole("button", { name: "Gmail" }));
  await waitFor(() => expect((screen.getByRole("radio", { name: /Your own Google app/ }) as HTMLInputElement).disabled).toBe(false));
}

describe("Your own Google app provider", () => {
  it("the picker lists the four options in order, and selecting Google calls set_provider", async () => {
    const { api } = setup({ provider: "composio" });
    const spy = vi.spyOn(api, "setProvider");
    await openGoogle().catch(() => {});
    expect(PROVIDERS.map(p => p.id)).toEqual(["imap", "apple_mail", "google", "composio", "none"]);
    const radios = screen.getAllByRole("radio");
    expect(radios.map(r => r.parentElement!.querySelector(".srcs-name")!.textContent)).toEqual(["Gmail app password", "Your own Google app", "Composio", "Off"]);
    expect(screen.getByText(/Needs a Google Cloud OAuth client that you create yourself/)).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /Your own Google app/ }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("google"));
    await waitFor(() => expect((screen.getByRole("radio", { name: /Your own Google app/ }) as HTMLInputElement).checked).toBe(true));
  });

  it("without a client id it shows the setup first, and saving calls google_config_set", async () => {
    const { api, google, opened } = setup({ clientId: null });
    await openGoogle();
    expect(await screen.findByLabelText("Client ID")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Connect Google account/ })).toBeNull();
    expect(dialog().textContent).toContain("Desktop app");
    fireEvent.click(screen.getByRole("link", { name: "https://console.cloud.google.com/apis/credentials" }));
    expect(opened).toEqual(["https://console.cloud.google.com/apis/credentials"]);
    fireEvent.change(screen.getByLabelText("Client ID"), { target: { value: " abc.apps.googleusercontent.com " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(google.calls.find(c => c.operation === "google_config_set")?.input).toEqual({ clientId: "abc.apps.googleusercontent.com" }));
    expect(await screen.findByRole("button", { name: /Connect Google account/ })).toBeTruthy();
    expect((await api.status()).configured).toBe(true);
  });

  it("after a successful sign-in the mailbox appears as a svc- source", async () => {
    const { api, google, opened } = setup();
    await openGoogle();
    fireEvent.click(await screen.findByRole("button", { name: /Connect Google account/ }));
    await waitFor(() => expect(opened[0]).toContain("accounts.google.com"));
    google.finishSignIn(MAIL);
    await waitFor(() => expect(lastSources.some(s => s.id === `svc-${SVC_ID}` && s.serviceId === SVC_ID)).toBe(true), { timeout: 4000 });
    const svc = (await api.status()).services[0]!;
    expect(svc).toMatchObject({ id: SVC_ID, provider: "google", toolkit: "gmail", account: MAIL, status: "active" });
    expect(await within(dialog()).findByText(`Connected ${MAIL}.`)).toBeTruthy();
  });

  it("removing an account calls connectors_disconnect with the service id", async () => {
    const { api, google } = setup({ accounts: [fakeGoogleAccount(MAIL)] });
    const spy = vi.spyOn(api, "disconnect");
    await openGoogle();
    fireEvent.click(await screen.findByRole("button", { name: /^Disconnect\s*me@gmail\.com$/ }));
    expect(spy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect account" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith(SVC_ID));
    await waitFor(() => expect(google.accounts()).toEqual([]));
    expect(google.calls.some(c => c.operation === "google_disconnect")).toBe(false);
    await waitFor(() => expect(within(dialog()).queryByRole("button", { name: /^Disconnect\s*me@gmail\.com$/ })).toBeNull());
  });

  it("an expired account shows its lastError and Reconnect starts the sign-in again", async () => {
    const msg = "invalid_grant: Token has been expired or revoked.";
    const { google } = setup({ accounts: [fakeGoogleAccount(MAIL, { status: "needs_reauth", lastError: msg })] });
    await openGoogle();
    const alert = await within(dialog()).findByText(msg);
    expect(alert.closest("[role=alert]")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Reconnect\s*me@gmail\.com$/ }));
    await waitFor(() => expect(google.calls.some(c => c.operation === "google_connect_start")).toBe(true));
  });

  it("the fake rejects set_credential and connect for google", async () => {
    const { api } = setup();
    await expect(api.setCredential("x")).rejects.toThrow(/google/);
    await expect(api.connect("gmail")).rejects.toThrow(/google/);
  });
});
