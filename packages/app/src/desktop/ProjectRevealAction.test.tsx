import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { toast } from "@freddai/ui/components/sonner";
import { ProjectTile } from "./ProjectTile";
import { ProjectRevealAction } from "./ProjectRevealAction";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(), openPath: vi.fn(), revealItemInDir: vi.fn() }));
vi.mock("@freddai/ui/components/sonner", () => ({ toast: { error: vi.fn() }, Toaster: () => null }));
vi.mock("./satellite", () => ({ useSatelliteMode: () => false }));

const platform = Object.getOwnPropertyDescriptor(Navigator.prototype, "platform");
const setPlatform = (value: string) => Object.defineProperty(navigator, "platform", { value, configurable: true });
beforeEach(() => { setPlatform("MacIntel"); vi.mocked(revealItemInDir).mockResolvedValue(undefined); vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.restoreAllMocks(); delete (navigator as { platform?: string }).platform; if (platform) Object.defineProperty(Navigator.prototype, "platform", platform); });

const tile = (path: string | null, name = "Alpha") => render(<ProjectTile
  project={{ name, color: "#888", path } as never} hasThreads={false} recent={[]} actions={null} onOpen={() => {}} onOpenThread={() => {}}
  revealActions={menu => <ProjectRevealAction menu={menu} project={{ name, path }} />} />);
const openMenu = async (name = "Alpha") => { await userEvent.click(screen.getByRole("button", { name: `More actions for ${name}` })); };

it("shows Reveal in Finder in the ellipsis menu and reveals the project's root folder", async () => {
  vi.mocked(invoke).mockResolvedValue("directory");
  tile("/Users/me/code/alpha");
  await openMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: /Reveal in Finder/ }));
  await waitFor(() => expect(revealItemInDir).toHaveBeenCalledWith("/Users/me/code/alpha"));
  expect(invoke).toHaveBeenCalledWith("project_folder_status", { path: "/Users/me/code/alpha" });
  expect(toast.error).not.toHaveBeenCalled();
});

it("says so, and does not reveal, when the folder is missing", async () => {
  vi.mocked(invoke).mockResolvedValue("missing");
  tile("/Volumes/gone/alpha");
  await openMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: /Reveal in Finder/ }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Can't reveal “Alpha”: folder not found at /Volumes/gone/alpha.", expect.anything()));
  expect(revealItemInDir).not.toHaveBeenCalled();
  expect(console.error).toHaveBeenCalledWith("project_reveal_in_finder_failed", expect.objectContaining({ reason: "folder_missing", path: "/Volumes/gone/alpha" }));
});

it("says so when the project has no local folder", async () => {
  tile(null);
  await openMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: /Reveal in Finder/ }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Can't reveal “Alpha”: this project has no local folder.", expect.anything()));
  expect(invoke).not.toHaveBeenCalled();
  expect(revealItemInDir).not.toHaveBeenCalled();
});

it("surfaces an error thrown by the opener", async () => {
  vi.mocked(invoke).mockResolvedValue("directory");
  vi.mocked(revealItemInDir).mockRejectedValue(new Error("boom"));
  tile("/p/a");
  await openMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: /Reveal in Finder/ }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Can't reveal “Alpha” in Finder: boom", expect.anything()));
});

it("is hidden on non-macOS", async () => {
  setPlatform("Win32");
  tile("/p/a");
  await openMenu();
  expect(screen.queryByRole("menuitem", { name: /Reveal in Finder/ })).toBeNull();
});
