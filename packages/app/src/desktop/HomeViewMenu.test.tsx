import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@freddai/ui/components/tooltip";
import { HomeViewMenu, type HomeViewMenuProps } from "./HomeViewMenu";

afterEach(cleanup);
const setup = (over: Partial<HomeViewMenuProps> = {}) => {
  const p: HomeViewMenuProps = { onAddProject: vi.fn(), showHidden: false, onShowHiddenChange: vi.fn(), hiddenCount: 2, recentLimit: 3, recentLimitMax: 10, onRecentLimitChange: vi.fn(), columns: "auto", onColumnsChange: vi.fn(), ...over };
  render(<TooltipProvider><HomeViewMenu {...p} /></TooltipProvider>);
  fireEvent.pointerDown(screen.getByRole("button", { name: "View options" }), { button: 0, ctrlKey: false });
  return p;
};

describe("HomeViewMenu", () => {
  it("shows the three segments and current values", async () => {
    setup({ columns: 4 });
    expect(await screen.findByText("Threads per project", { selector: "[data-slot=dropdown-menu-label]" })).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: "3", checked: true })).toBeTruthy();
    expect(within(screen.getByRole("group", { name: "Columns" })).getByRole("menuitemradio", { name: "4" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menuitemcheckbox", { name: /Show hidden projects/ }).getAttribute("aria-checked")).toBe("false");
  });
  it("Add project calls the handler and closes the menu", async () => {
    const p = setup();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add project" }));
    expect(p.onAddProject).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });
  it("the hidden checkbox toggles and keeps the menu open", async () => {
    const p = setup();
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /Show hidden projects/ }));
    expect(p.onShowHiddenChange).toHaveBeenCalledWith(true);
    expect(screen.getByRole("menu")).toBeTruthy();
  });
  it("segment selection calls the setters", async () => {
    const p = setup();
    fireEvent.click(await within(await screen.findByRole("group", { name: "Threads per project" })).findByRole("menuitemradio", { name: "5" }));
    expect(p.onRecentLimitChange).toHaveBeenCalledWith(5);
    fireEvent.click(within(screen.getByRole("group", { name: "Columns" })).getByRole("menuitemradio", { name: "3" }));
    expect(p.onColumnsChange).toHaveBeenCalledWith(3);
    fireEvent.click(within(screen.getByRole("group", { name: "Columns" })).getByRole("menuitemradio", { name: "Auto" }));
    expect(p.onColumnsChange).toHaveBeenLastCalledWith("auto");
  });
  it("Escape closes the menu", async () => {
    setup();
    fireEvent.keyDown(await screen.findByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("HomeViewMenu virtual office", () => {
  it("lists office versions; selecting persists, keeps the menu open", async () => {
    localStorage.removeItem("freddai.office.version.v1");
    setup();
    const g = await screen.findByRole("group", { name: "Virtual office" });
    expect(within(g).getAllByRole("menuitemradio").map(e => e.textContent)).toEqual(["Classic", "Campus", "Towers", "Transit", "Orbits"]);
    expect(within(g).getByRole("menuitemradio", { name: "Campus" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(g).getByRole("menuitemradio", { name: "Classic" }));
    expect(localStorage.getItem("freddai.office.version.v1")).toBe("v1");
    expect(within(screen.getByRole("group", { name: "Virtual office" })).getByRole("menuitemradio", { name: "Classic" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("menu")).toBeTruthy();
    localStorage.removeItem("freddai.office.version.v1");
  });
});
