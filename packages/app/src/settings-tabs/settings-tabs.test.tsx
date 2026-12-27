import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useState } from "react";
import { SettingsPanel } from "../desktop/SettingsPanel";
import { MobileApp } from "../mobile/MobileApp";
import { disconnectedClient, type CompanionSnapshot } from "../mobile/companion";

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => false, invoke: vi.fn(async () => null) }));
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Desktop({ start = "settings" }: { start?: string }) {
  const [page, setPage] = useState(start);
  return <SettingsPanel page open current={page} title={`page:${page}`} description="" onNavigate={setPage} onClose={() => {}} onRestoreFocus={() => {}}>{null}</SettingsPanel>;
}
const pick = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name }));
const heading = () => screen.getByRole("heading", { level: 1 }).textContent;

it("desktop: every settings page is reachable from the tabs", () => {
  render(<Desktop />);
  const seen = new Set<string>();
  for (const tab of screen.getAllByRole("tab").map(t => t.textContent!)) {
    pick(tab);
    expect(screen.getByRole("tab", { name: tab }).getAttribute("aria-selected")).toBe("true");
    seen.add(heading()!);
    for (const b of screen.queryByRole("group", { name: tab }) ? within(screen.getByRole("group", { name: tab })).getAllByRole("button") : []) { fireEvent.click(b); seen.add(heading()!); }
  }
  // The 21 entries of the sidebar the tabs replaced.
  expect([...seen].map(s => s.slice(5)).sort()).toEqual(["agentconfig", "appearance", "background", "commander", "companion", "crm", "google", "help", "import", "mcp", "notifications", "projects", "schedules", "scout", "scoutmodel", "screengrab", "settings", "skills", "threads", "updates", "voice", "weblogins"].sort());
});
it.each([["usage", "Agents and models"], ["project", "General"], ["google", "Connections"], ["help", "Advanced"]])("desktop: a link to %s opens the %s tab with focus on its heading", (page, tab) => {
  render(<Desktop start={page} />);
  expect(screen.getByRole("tab", { selected: true }).textContent).toBe(tab);
  expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
});
it("desktop: a tab reopens on the section last used in it, and picking a tab keeps focus on it", () => {
  render(<Desktop />);
  fireEvent.click(screen.getByRole("button", { name: "Skills" }));
  const voice = screen.getByRole("tab", { name: "Voice" });
  act(() => voice.focus());
  expect(heading()).toBe("page:voice");
  expect(document.activeElement).toBe(voice);
  pick("Agents and models");
  expect(heading()).toBe("page:skills");
});

const data: CompanionSnapshot = { projects: [{ id: "a", name: "Alpha", color: "#112233", canStart: false }], threads: [], canReorderProjects: true };
async function openMobile(client: object = {}, extra: object = {}) {
  render(<MobileApp client={{ ...disconnectedClient, snapshot: vi.fn().mockResolvedValue(data), updateProjectOrganization: vi.fn(), ...client }} {...extra} />);
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  await screen.findByRole("tab", { name: "General" });
}
it("companion: tabs appear only when they have content, and Usage is what opens", async () => {
  await openMobile();
  expect(screen.getAllByRole("tab").map(t => t.textContent)).toEqual(["Agents and models", "General", "Connections", "Appearance"]);
  expect(screen.getByText("Usage")).toBeTruthy();
});
it("companion: device settings add an Advanced tab and speech adds Voice", async () => {
  await openMobile({ localSpeech: vi.fn(() => new Promise(() => {})) }, { deviceSettings: <p>Device things</p> });
  expect(screen.getAllByRole("tab").map(t => t.textContent)).toEqual(["Agents and models", "General", "Voice", "Connections", "Appearance", "Advanced"]);
  pick("Advanced");
  expect(screen.getByText("Device things").closest("[hidden]")).toBeNull();
});
it("companion: a half-typed name survives switching tabs, and the bubble color is under Appearance", async () => {
  await openMobile();
  pick("General");
  fireEvent.change(await screen.findByRole("textbox", { name: "Project name for Alpha" }), { target: { value: "Half typed" } });
  pick("Appearance");
  await waitFor(() => expect(screen.getByRole("button", { name: "Choose message bubble color" })).toBeTruthy());
  expect(screen.queryByRole("textbox", { name: "Project name for Alpha" })).toBeNull();
  pick("General");
  expect((screen.getByRole("textbox", { name: "Project name for Alpha" }) as HTMLInputElement).value).toBe("Half typed");
});
