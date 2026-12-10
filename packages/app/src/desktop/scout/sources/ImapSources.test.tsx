import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTestState, TEST_NOW } from "../overview/test-state";
import type { Source } from "../types";
import { createFakeConnectorsApi, PROVIDERS } from "./connectors-client";
import { SourcesTab } from "./SourcesTab";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
afterEach(() => { cleanup(); });
const noop = () => {};

type Api = ReturnType<typeof createFakeConnectorsApi>;
let lastSources: Source[] = [];
function Host({ api, openExternal }: { api: Api; openExternal?: (u: string) => void }) {
  const base = makeTestState();
  const [sources, setSources] = useState<Source[]>(base.items.sources);
  lastSources = sources;
  return <SourcesTab state={{ ...base, items: { ...base.items, sources } }} now={TEST_NOW} api={api} onSourcesChange={setSources} onWorkspaceAction={noop} openExternal={openExternal} />;
}
const IMAP_SVC = { id: "imap-aaaaaaaaaaaa", provider: "imap", toolkit: "gmail", label: "Gmail", account: "me@gmail.com", status: "active" as const, connectedAt: new Date(TEST_NOW - 3_600_000).toISOString(), lastError: null };
const dialog = () => screen.getByTestId("add-source-dialog");
async function openImap(api: Api) {
  render(<Host api={api} openExternal={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: /Add source/ }));
  fireEvent.click(within(dialog()).getByRole("button", { name: "Gmail" }));
  await waitFor(() => expect((screen.getByRole("radio", { name: /Gmail app password/ }) as HTMLInputElement).disabled).toBe(false));
}
const fill = (email: string, pw: string) => {
  fireEvent.change(screen.getByLabelText("Gmail address"), { target: { value: email } });
  fireEvent.change(screen.getByLabelText("App password"), { target: { value: pw } });
};
const submitBtn = () => screen.getByRole("button", { name: /Add mailbox|Checking with Gmail/ }) as HTMLButtonElement;

describe("Gmail app password provider", () => {
  it("the picker offers the four options with what each needs, and switching calls set_provider", async () => {
    const api = createFakeConnectorsApi({ configured: true });
    const spy = vi.spyOn(api, "setProvider");
    await openImap(api);
    expect(PROVIDERS.map(p => p.id)).toEqual(["imap", "apple_mail", "google", "composio", "none"]);
    expect(screen.getAllByRole("radio")).toHaveLength(4);
    expect(screen.getByText("Works with a Google app password. No API key or sign-up.")).toBeTruthy();
    expect(screen.getByText(/Needs a Composio account and an API key/)).toBeTruthy();
    expect((screen.getByRole("radio", { name: /Composio/ }) as HTMLInputElement).checked).toBe(true);
    // Composio copy is shown while Composio is active.
    expect(screen.getByRole("button", { name: "Connect a new account with Composio" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /Gmail app password/ }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("imap"));
    await waitFor(() => expect(screen.getByLabelText("Gmail address")).toBeTruthy());
    // Composio-specific copy is gone once another provider is active.
    expect(screen.queryByRole("button", { name: /Composio/ })).toBeNull();
    expect(screen.queryByText("Connected services provider")).toBeNull();
    expect(screen.queryByLabelText("API key")).toBeNull();
    expect(screen.queryByText(/Connect a new account with Composio/)).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /Off/ }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("none"));
  });

  it("submit is disabled until both fields are filled and the email looks like an address", async () => {
    await openImap(createFakeConnectorsApi({ provider: "imap" }));
    expect(submitBtn().disabled).toBe(true);
    fill("me@gmail.com", "");
    expect(submitBtn().disabled).toBe(true);
    fill("", "abcd efgh ijkl mnop");
    expect(submitBtn().disabled).toBe(true);
    fill("not-an-address", "abcd efgh ijkl mnop");
    expect(submitBtn().disabled).toBe(true);
    fill("me@gmail.com", "abcd efgh ijkl mnop");
    expect(submitBtn().disabled).toBe(false);
    expect((screen.getByLabelText("App password") as HTMLInputElement).type).toBe("password");
  });

  it("adding an account sends the exact JSON, the mailbox appears and becomes a svc- source, and the password is cleared", async () => {
    const api = createFakeConnectorsApi({ provider: "imap" });
    const spy = vi.spyOn(api, "setCredential");
    await openImap(api);
    fill(" me@gmail.com ", "abcd efgh ijkl mnop");
    fireEvent.click(submitBtn());
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(spy).toHaveBeenCalledWith(JSON.stringify({ email: "me@gmail.com", appPassword: "abcdefghijklmnop" }));
    await waitFor(() => expect(within(dialog()).getAllByTestId("connection-row")[0]!.textContent).toContain("me@gmail.com"));
    expect((screen.getByLabelText("App password") as HTMLInputElement).value).toBe("");
    const svc = (await api.status()).services[0]!;
    expect(svc.id).toMatch(/^imap-[0-9a-f]{12}$/);
    expect(lastSources.some(s => s.id === `svc-${svc.id}` && s.serviceId === svc.id)).toBe(true);
  });

  it("blocks a double submit and shows a pending state", async () => {
    const api = createFakeConnectorsApi({ provider: "imap" });
    let release: () => void = () => {};
    const real = api.setCredential.bind(api);
    const spy = vi.spyOn(api, "setCredential").mockImplementation(async v => { await new Promise<void>(r => { release = r; }); return real(v); });
    await openImap(api);
    fill("me@gmail.com", "abcdefghijklmnop");
    fireEvent.click(submitBtn());
    await waitFor(() => expect(submitBtn().disabled).toBe(true));
    expect(submitBtn().textContent).toContain("Checking with Gmail");
    fireEvent.submit(screen.getByRole("form", { name: "Add a Gmail mailbox" }));
    expect(spy).toHaveBeenCalledTimes(1);
    release();
    await waitFor(() => expect(submitBtn().textContent).toBe("Add mailbox"));
  });

  it("shows the backend error verbatim next to the form and keeps the typed email", async () => {
    const msg = "imap: [AUTHENTICATIONFAILED] Application-specific password required.";
    const api = createFakeConnectorsApi({ provider: "imap", imapLoginError: msg });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await openImap(api);
    fill("me@gmail.com", "wrong");
    fireEvent.click(submitBtn());
    const alert = await screen.findByText(msg);
    expect(alert.getAttribute("role")).toBe("alert");
    expect((screen.getByLabelText("Gmail address") as HTMLInputElement).value).toBe("me@gmail.com");
    expect((await api.status()).services).toEqual([]);
    expect(lastSources.some(s => s.serviceId)).toBe(false);
  });

  it("removing an account calls disconnect with its id after a confirmation", async () => {
    const api = createFakeConnectorsApi({ provider: "imap", services: [IMAP_SVC] });
    const spy = vi.spyOn(api, "disconnect");
    await openImap(api);
    fireEvent.click(screen.getByRole("button", { name: "Remove me@gmail.com" }));
    expect(spy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect and remove" }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith("imap-aaaaaaaaaaaa"));
    await waitFor(() => expect(within(dialog()).queryByTestId("connection-row")).toBeNull());
  });

  it("a failed account shows its lastError and Update password reopens the form with the email", async () => {
    const api = createFakeConnectorsApi({ provider: "imap", services: [{ ...IMAP_SVC, status: "failed", lastError: "imap: app password was revoked" }] });
    await openImap(api);
    expect(within(dialog()).getAllByText("imap: app password was revoked").length).toBeGreaterThan(0);
    expect((screen.getByLabelText("Gmail address") as HTMLInputElement).value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Update password for me@gmail.com" }));
    expect((screen.getByLabelText("Gmail address") as HTMLInputElement).value).toBe("me@gmail.com");
    fireEvent.change(screen.getByLabelText("App password"), { target: { value: "newp newp newp newp" } });
    fireEvent.click(submitBtn());
    await waitFor(() => expect(within(dialog()).queryByText("imap: app password was revoked")).toBeNull());
    expect((await api.status()).services[0]!.status).toBe("active");
  });

  it("the app password link opens in the system browser", async () => {
    const opened: string[] = [];
    const api = createFakeConnectorsApi({ provider: "imap" });
    render(<Host api={api} openExternal={u => { opened.push(u); }} />);
    fireEvent.click(screen.getByRole("button", { name: /Add source/ }));
    fireEvent.click(within(dialog()).getByRole("button", { name: "Gmail" }));
    fireEvent.click(await screen.findByRole("link", { name: "https://myaccount.google.com/apppasswords" }));
    expect(opened).toEqual(["https://myaccount.google.com/apppasswords"]);
    expect(dialog().textContent).toContain("system keychain on this Mac");
  });
});
