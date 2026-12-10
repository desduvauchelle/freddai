import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureState } from "../fixture";
import type { AutoBucketState } from "../auto-api";
import { RulesBucketList } from "../rules/RulesBucketList";
import { liveBuckets } from "../rules/rules-model";
import { ActivationStrip } from "./ActivationStrip";
import type { ScoutAuto } from "./auto-model";
import { BucketModeIcon, MODE_ICON } from "./mode-icon";
import { MODE_NAME, modeKeyOf } from "./mode-model";
import { TooltipProvider } from "@freddai/ui/components/tooltip";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const row = (id: string, o: Partial<AutoBucketState> = {}): AutoBucketState => ({ bucket_id: id, name: id, mode: "draft", revision: null, current_revision: "r", enforcement: null, paused: false, warnings: [], account: null, project: null, open_issues: 0, pending_proposals: 0, ...o });
const mkAuto = (rows: AutoBucketState[], o: Partial<ScoutAuto> = {}): ScoutAuto => ({ loaded: true, canActivate: true, buckets: Object.fromEntries(rows.map(r => [r.bucket_id, r])),
  refresh: async () => {}, activate: vi.fn(async () => ({ ok: true as const, text: "ok" })), pause: vi.fn(async () => ({ ok: true as const, text: "ok" })), ...o });
const iconClass = (el: Element | null | undefined) => el?.querySelector("svg")?.getAttribute("class") ?? "";

describe("shared bucket mode icons", () => {
  it("one mapping: Off=Power, Baby monitor=Baby, Automatic=Bot, Paused=Pause, with the user-facing names", () => {
    expect(MODE_NAME).toMatchObject({ draft: "Off", training: "Baby monitor", automatic: "Automatic", paused: "Paused" });
    expect(Object.keys(MODE_ICON).sort()).toEqual(Object.keys(MODE_NAME).sort());
    expect(modeKeyOf("training", true)).toBe("paused");
    expect(modeKeyOf("draft", true)).toBe("draft");
    expect(modeKeyOf("automatic", false)).toBe("automatic");
  });

  it("the left list shows an icon and label for every mode, matching the editor's mode control", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const state = fixtureState();
    const [a, b, c, d, e] = liveBuckets(state);
    const auto = mkAuto([row(a!.id, { mode: "draft" }), row(b!.id, { mode: "training" }), row(c!.id, { mode: "automatic" }), row(d!.id, { mode: "training", paused: true })]);
    render(<RulesBucketList state={state} auto={auto} onSelect={() => {}} onNew={() => {}} />);
    const at = (id: string) => screen.getByTestId(`status-${id}`);
    expect([at(a!.id).getAttribute("aria-label"), at(b!.id).getAttribute("aria-label"), at(c!.id).getAttribute("aria-label"), at(d!.id).getAttribute("aria-label")]).toEqual(["Off", "Baby monitor", "Automatic", "Paused"]);
    expect([iconClass(at(a!.id)), iconClass(at(b!.id)), iconClass(at(c!.id)), iconClass(at(d!.id))].map(c => /lucide-(\w+)/.exec(c)?.[1])).toEqual(["power", "baby", "bot", "pause"]);
    expect(at(a!.id).className).toContain("bmi-muted");
    expect(at(b!.id).className).toContain("bmi-training");
    expect(at(c!.id).className).toContain("bmi-automatic");
    expect(at(e!.id).getAttribute("aria-label")).toBe("Mode unknown");
    // The editor's segmented control uses the same three icons.
    cleanup();
    render(<ActivationStrip bucket={a!} sources={state.items.sources} auto={auto} />);
    const seg = (n: string) => screen.getByRole("radio", { name: n });
    expect(/lucide-(\w+)/.exec(iconClass(seg("Off")))?.[1]).toBe("power");
    expect(/lucide-(\w+)/.exec(iconClass(seg("Baby monitor")))?.[1]).toBe("baby");
    expect(/lucide-(\w+)/.exec(iconClass(seg("Automatic")))?.[1]).toBe("bot");
  });

  it("a bucket the host has no entry for shows Mode unknown in the list and logs, never Off", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const state = fixtureState();
    const [a] = liveBuckets(state);
    render(<RulesBucketList state={state} auto={mkAuto([])} onSelect={() => {}} onNew={() => {}} />);
    expect(screen.getByTestId(`status-${a!.id}`).getAttribute("aria-label")).toBe("Mode unknown");
    expect(err.mock.calls.some(c => c[0] === "scout.list.mode_missing")).toBe(true);
  });

  it("the component names the mode in its aria-label", () => {
    render(<TooltipProvider><BucketModeIcon mode="automatic" /></TooltipProvider>);
    expect(screen.getByRole("img", { name: "Automatic" })).toBeTruthy();
  });
});
