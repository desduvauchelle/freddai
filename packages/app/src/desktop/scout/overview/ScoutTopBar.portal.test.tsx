import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TitlebarEndSlotContext, TitlebarSectionsContext, TitlebarSlotContext, type TitlebarSection } from "../../titlebar-slot";
import { ScoutTopBar } from "./ScoutTopBar";
import { makeTestState } from "./test-state";

afterEach(cleanup);
const props = () => ({ state: makeTestState(), current: "overview" as const, toCheck: 3, onRunInflowNow: () => {}, onOpenInflow: () => {}, actions: <button type="button">chat</button> });

describe("ScoutTopBar in the window titlebar", () => {
  it("portals the whole bar, inflow pill included, into the titlebar slot when one is provided", () => {
    const slot = document.createElement("div");
    slot.className = "titlebar-slot";
    document.body.appendChild(slot);
    const host = render(<TitlebarSlotContext.Provider value={slot}><ScoutTopBar {...props()} /></TitlebarSlotContext.Provider>);
    expect(slot.contains(screen.getByTestId("inflow-pill"))).toBe(true);
    expect(slot.contains(screen.getByTestId("open-overview"))).toBe(true);
    expect(host.container.querySelector("[data-testid=scout-topbar]")).toBeNull();
    slot.remove();
  });

  it("puts the chat button in the end slot and hands the sections to the host, in order, without a Suggestions entry", () => {
    const slot = document.createElement("div"), end = document.createElement("div");
    document.body.append(slot, end);
    let sections: TitlebarSection[] = [];
    render(<TitlebarSlotContext.Provider value={slot}><TitlebarEndSlotContext.Provider value={end}><TitlebarSectionsContext.Provider value={s => { sections = s; }}><ScoutTopBar {...props()} current="rules" onOpenBuckets={() => {}} onOpenSources={() => {}} onOpenActivity={() => {}} /></TitlebarSectionsContext.Provider></TitlebarEndSlotContext.Provider></TitlebarSlotContext.Provider>);
    expect(end.textContent).toBe("chat");
    expect(slot.textContent).not.toContain("chat");
    expect(sections.map(x => x.label)).toEqual(["Buckets", "Sources", "Activity"]);
    expect(sections.find(x => x.current)?.testId).toBe("open-buckets");
    slot.remove(); end.remove();
  });

  it("renders inline, as before, when no slot is provided", () => {
    const host = render(<ScoutTopBar {...props()} />);
    expect(host.container.contains(screen.getByTestId("inflow-pill"))).toBe(true);
  });
});
