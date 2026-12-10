import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImportFromScout } from "./ImportFromScout";
import type { ImportResult, ImportStatus, ScoutImportApi } from "./import-api";
import { importErrorMessage } from "./import-model";

afterEach(() => cleanup());

const found: ImportStatus = { scout_app_found: true, scout_app_path: "/x/com.scout.desktop", files: [{ name: "scout-inbox.json", bytes: 2048 }, { name: "scout-skills/", bytes: 10 }], already_imported: false };
const RESULT: ImportResult = {
  copied: [{ name: "scout-inbox.json", bytes: 2048 }, { name: "scout-buckets.json", bytes: 100 }, { name: "scout-notes/", bytes: 5 }],
  paused_activations: 4,
  needs_reconnect: [
    { kind: "composio_connection", label: "Gmail (work)", why: "Reconnect it in Settings > Connected services." },
    { kind: "google_account", label: "me@example.com", why: "Connect it in Settings > Google accounts." },
    { kind: "openrouter_key", label: "OpenRouter API key", why: "Add your key." },
  ],
  unresolved: [
    { file: "scout-automation/activations.json", kind: "agent_account", id: "a1", used_by: "activation of bucket b1" },
    { file: "scout-automation/activations.json", kind: "agent_account", id: "a1", used_by: "activation of bucket b2" },
    { file: "scout-automation/activations.json", kind: "agent_account", id: "a1", used_by: "activation of bucket b3" },
  ],
  migrated: false, connectors: [],
};
function fake(status: Partial<ImportStatus> = {}, run: ScoutImportApi["run"] = async () => RESULT): ScoutImportApi & { run: ReturnType<typeof vi.fn> } {
  return { status: vi.fn(async () => ({ ...found, ...status })), run: vi.fn(run) } as never;
}

describe("ImportFromScout", () => {
  it("shows the card in the pane only when Scout is empty and the Scout app is found and not imported", async () => {
    const a = fake();
    const { rerender } = render(<ImportFromScout api={a} mode="pane" empty onImported={() => {}} />);
    expect(await screen.findByTestId("scout-import-card")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Import from Scout" })).toBeTruthy();
    expect(screen.getByText(/The Scout app's data is not changed/)).toBeTruthy();
    expect(screen.getByText(/arrive paused/)).toBeTruthy();
    rerender(<ImportFromScout api={a} mode="pane" empty={false} onImported={() => {}} />);
    expect(screen.queryByTestId("scout-import-card")).toBeNull();
  });

  it.each([
    ["the Scout app is not found", { scout_app_found: false }],
    ["it was already imported", { already_imported: true }],
  ])("shows nothing in the pane when %s", async (_n, status) => {
    const a = fake(status);
    render(<ImportFromScout api={a} mode="pane" empty onImported={() => {}} />);
    await waitFor(() => expect(a.status).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByTestId("scout-import-card")).toBeNull();
    expect(screen.queryByRole("button", { name: "Import from Scout" })).toBeNull();
  });

  it("in Settings the card is reachable even when the pane has data, and says so when already imported", async () => {
    const a = fake();
    const first = render(<ImportFromScout api={a} mode="settings" empty={false} onImported={() => {}} />);
    expect(await screen.findByTestId("scout-import-card")).toBeTruthy();
    first.unmount();
    render(<ImportFromScout api={fake({ already_imported: true })} mode="settings" empty={false} onImported={() => {}} />);
    expect(await screen.findByTestId("scout-import-done")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Import from Scout" })).toBeNull();
  });

  it("disables the button while running, then shows the summary and reloads", async () => {
    let finish!: (r: ImportResult) => void;
    const a = fake({}, () => new Promise<ImportResult>(r => { finish = r; }));
    const onImported = vi.fn(async () => {});
    render(<ImportFromScout api={a} mode="pane" empty onImported={onImported} />);
    const button = await screen.findByRole("button", { name: "Import from Scout" });
    fireEvent.click(button);
    const busy = await screen.findByRole("button", { name: /Importing/ }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    fireEvent.click(busy);
    expect(a.run).toHaveBeenCalledTimes(1);
    finish(RESULT);
    const result = await screen.findByTestId("scout-import-result");
    expect(result.textContent).toContain("Copied 3 items");
    expect(screen.getByTestId("scout-import-paused").textContent).toContain("4 buckets imported paused");
    const reconnect = screen.getByTestId("scout-import-reconnect").textContent ?? "";
    expect(reconnect).toContain("Gmail (work)");
    expect(reconnect).toContain("Settings > Connected services");
    expect(reconnect).toContain("Settings > Google accounts");
    expect(reconnect).toContain("Settings > Scout model (OpenRouter)");
    expect(screen.getByTestId("scout-import-unresolved").textContent).toContain("3 buckets point at an agent account that doesn't exist here");
    expect(onImported).toHaveBeenCalledTimes(1);
    // Stays until dismissed.
    expect(screen.queryByTestId("scout-import-card")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("scout-import-result")).toBeNull();
  });

  it("shows a failed reload loudly next to the summary", async () => {
    render(<ImportFromScout api={fake()} mode="pane" empty onImported={async () => { throw new Error("disk gone"); }} />);
    fireEvent.click(await screen.findByRole("button", { name: "Import from Scout" }));
    expect((await screen.findByTestId("scout-import-reload-error")).textContent).toContain("disk gone");
  });

  it.each([
    ["scout_running", "scout.import.scout_running: The Scout app is running (its host.lock is held). Quit Scout first, then import.", "Quit the Scout app, then try again."],
    ["scout_not_found", "scout.import.scout_not_found: Scout app data folder not found at /x", "The Scout app's data was not found on this Mac"],
    ["already_imported", "scout.import.already_imported: scout-v6 already holds Scout data (scout-inbox.json)", "Scout already has data here"],
    ["nothing_to_import", "scout.import.nothing_to_import: The Scout app folder has no scout-inbox.json.", "The Scout app has no inbox to import yet."],
    ["validation_failed", "scout.import.validation_failed: scout-buckets.json: version must be 7; nothing was imported", "did not pass checks, so nothing was imported. scout-buckets.json: version must be 7"],
    ["land_failed", "scout.import.land_failed: /r/scout-v6: denied; scout-v6 was restored, nothing was imported", "Could not save the imported data"],
  ])("renders a specific alert for %s and can retry", async (_reason, hostError, expected) => {
    const a = fake({}, async () => { throw hostError; });
    render(<ImportFromScout api={a} mode="pane" empty onImported={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Import from Scout" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(expected);
    expect((screen.getByRole("button", { name: "Import from Scout" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId("scout-import-result")).toBeNull();
  });

  it("an unknown error is shown as the host wrote it", () => {
    expect(importErrorMessage("boom")).toBe("Could not import from the Scout app: boom");
  });

  it("a failed status check is an alert, not silence", async () => {
    const a: ScoutImportApi = { status: async () => { throw "host offline"; }, run: vi.fn() as never };
    render(<ImportFromScout api={a} mode="pane" empty onImported={() => {}} />);
    expect((await screen.findByRole("alert")).textContent).toContain("host offline");
  });

  it("every reconnect line and the agent-account line has a button that opens the page it names", async () => {
    const onOpen = vi.fn();
    render(<ImportFromScout api={fake()} mode="pane" empty onImported={() => {}} onOpen={onOpen} />);
    fireEvent.click(await screen.findByRole("button", { name: "Import from Scout" }));
    const reconnect = await screen.findByTestId("scout-import-reconnect");
    const buttons = Array.from(reconnect.querySelectorAll("button"));
    expect(buttons).toHaveLength(3);
    buttons.forEach(b => fireEvent.click(b));
    expect(onOpen.mock.calls.map(c => c[0])).toEqual(["google", "google", "scoutmodel"]);
    fireEvent.click(screen.getByRole("button", { name: "Open buckets" }));
    expect(onOpen).toHaveBeenLastCalledWith("rules");
  });
});
