import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureState, FIXTURE_NOW } from "../fixture";
import type { AutoBucketState } from "../auto-api";
import { ActivationStrip } from "./ActivationStrip";
import { automaticBlockers, CLASSIFIER_OFF_WARNING, useScoutAuto, type ScoutAuto } from "./auto-model";

const api = vi.hoisted(() => ({ proposals: vi.fn(async () => ({ proposals: [] as unknown[] })), state: vi.fn(), activate: vi.fn(), pause: vi.fn(), isAvailable: vi.fn(() => true) }));
vi.mock("../auto-api", () => ({ scoutAutoApi: api }));

afterEach(cleanup);
beforeEach(() => { api.state.mockReset(); api.activate.mockReset(); api.pause.mockReset(); });

const row = (o: Partial<AutoBucketState> = {}): AutoBucketState => ({
  bucket_id: "b-support", name: "Support email", mode: "draft", revision: null, current_revision: "rev-2", enforcement: null, paused: false,
  warnings: [], account: null, project: null, open_issues: 0, pending_proposals: 0, ...o,
});
/** A ScoutAuto the components can read, without the hook. */
const fakeAuto = (rows: AutoBucketState[], o: Partial<ScoutAuto> = {}): ScoutAuto => ({
  loaded: true, canActivate: true, buckets: Object.fromEntries(rows.map(r => [r.bucket_id, r])),
  refresh: vi.fn(async () => {}), activate: vi.fn(async (_id, mode) => ({ ok: true as const, text: `Rule set · ${mode}` })), pause: vi.fn(async () => ({ ok: true as const, text: "Paused" })), ...o,
});

function detail(auto: ScoutAuto | undefined, state = fixtureState()) {
  const bucket = state.buckets.buckets.find(b => b.id === "b-support")!;
  const onEdit = vi.fn();
  render(<ActivationStrip bucket={bucket} sources={state.items.sources} auto={auto} sample={state.sample && !auto} />);
  return { onEdit };
}
const real = () => ({ ...fixtureState(), sample: false });

describe("activation strip", () => {
  it("renders the host mode, paused and the advisory warning", () => {
    detail(fakeAuto([row({ mode: "training", revision: "rev-2", enforcement: "advisory", paused: true, warnings: ["claude cannot be sandboxed by Freddai.", "Source Slack has no adapter."] })]), real());
    const strip = screen.getByTestId("activation-strip");
    expect(within(strip).getByRole("radio", { name: /Baby monitor/ }).getAttribute("aria-checked")).toBe("true");
    expect(within(strip).getByText("Paused")).toBeTruthy();
    expect(within(strip).getByText("advisory")).toBeTruthy();
    expect(within(strip).getByRole("list", { name: "Warnings" }).textContent).toContain("Slack has no adapter");
    expect(within(strip).getByRole("button", { name: "Resume" })).toBeTruthy();
    expect(within(strip).getByRole("radio", { name: "Off" }).getAttribute("aria-checked")).toBe("false");
  });

  describe("no rules and no Scout model", () => {
    const strip = (onOpenScoutModel?: () => void) => {
      const state = real();
      render(<ActivationStrip bucket={state.buckets.buckets.find(b => b.id === "b-support")!} sources={state.items.sources} auto={fakeAuto([row({ mode: "training", revision: "rev-2", warnings: [CLASSIFIER_OFF_WARNING] })])} onOpenScoutModel={onOpenScoutModel} />);
      return screen.getByRole("list", { name: "Warnings" });
    };
    it("shows the host's warning with a Scout model button that opens the model settings", () => {
      const open = vi.fn();
      const list = strip(open);
      expect(list.textContent).toContain("needs a Scout model to recognise mail");
      fireEvent.click(within(list).getByRole("button", { name: "Scout model" }));
      expect(open).toHaveBeenCalledTimes(1);
    });
    it("is text only when nothing can open the settings", () => {
      const list = strip();
      expect(list.textContent).toContain("Settings › Scout › Scout model");
      expect(within(list).queryByRole("button")).toBeNull();
    });
    it("other warnings never get the button", () => {
      const state = real();
      render(<ActivationStrip bucket={state.buckets.buckets.find(b => b.id === "b-support")!} sources={state.items.sources} auto={fakeAuto([row({ mode: "training", revision: "rev-2", warnings: ["Source Slack has no adapter."] })])} onOpenScoutModel={vi.fn()} />);
      expect(within(screen.getByRole("list", { name: "Warnings" })).queryByRole("button")).toBeNull();
    });
  });

  it("an edited bucket shows no warning or Review button and keeps Automatic available", () => {
    // The host no longer reports an "edited since it was turned on" state: the revision differs and nothing changes in the strip.
    detail(fakeAuto([row({ mode: "training", revision: "rev-1", current_revision: "rev-2", enforcement: "enforced" })]), real());
    expect(screen.queryByTestId("stale-banner")).toBeNull();
    expect(screen.queryByText(/Edited since/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
    // Whatever blocks Automatic for this fixture (an unsupported step), it is never "edited since it was turned on".
    expect(screen.getByRole("radio", { name: /Automatic/ }).getAttribute("title") ?? "").not.toMatch(/Edited since/);
    expect(screen.getByRole("radio", { name: /Baby monitor/ }).getAttribute("aria-checked")).toBe("true");
  });

  it("an unassigned bucket cannot be set to Baby monitor or Automatic, with a tooltip saying why", () => {
    const state = structuredClone(real());
    state.buckets.buckets.find(b => b.id === "b-support")!.sourceIds = [];
    detail(fakeAuto([row()]), state);
    const baby = screen.getByRole("radio", { name: /Baby monitor/ }) as HTMLButtonElement;
    const automatic = screen.getByRole("radio", { name: /Automatic/ }) as HTMLButtonElement;
    expect(baby.disabled).toBe(true); expect(automatic.disabled).toBe(true);
    expect(baby.getAttribute("title")).toMatch(/No email account assigned/);
    expect(automatic.getAttribute("title")).toMatch(/No email account assigned/);
    expect((screen.getByRole("radio", { name: "Off" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows the host's error next to the control when activation fails", async () => {
    const auto = fakeAuto([row()], { activate: vi.fn(async () => ({ ok: false as const, message: "Bucket \"Support\" has no email account assigned" })) });
    detail(auto, real());
    fireEvent.click(screen.getByRole("radio", { name: /Baby monitor/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("has no email account assigned");
  });

  it("shows a thrown activate error too", async () => {
    const auto = fakeAuto([row()], { activate: vi.fn(async () => { throw new Error("host exploded"); }) });
    detail(auto, real());
    fireEvent.click(screen.getByRole("radio", { name: /Baby monitor/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("host exploded");
  });

  it("a bucket the host listed before it was saved (new bucket from emails) triggers one auto refresh instead of staying Mode unknown", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const auto = fakeAuto([row({ bucket_id: "b-other" })]);
    detail(auto, real());
    expect(auto.refresh).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it("while loading or failed it shows that, and a loaded state without the bucket is Mode unknown (logged), never Off", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    detail(fakeAuto([], { loaded: false, canActivate: false }), real());
    expect(screen.getByTestId("mode-state").getAttribute("data-state")).toBe("loading");
    expect(screen.getByRole("radio", { name: "Off" }).getAttribute("aria-checked")).toBe("false");
    cleanup();
    detail(fakeAuto([], { loaded: true, canActivate: false, error: "host down" }), real());
    expect(screen.getByTestId("mode-state").getAttribute("data-state")).toBe("error");
    expect(screen.getByRole("radio", { name: "Off" }).getAttribute("aria-checked")).toBe("false");
    expect(err).not.toHaveBeenCalledWith("scout.editor.mode_missing", expect.anything());
    cleanup();
    detail(fakeAuto([]), real());
    expect(screen.getByTestId("mode-state").textContent).toBe("Mode unknown");
    expect(screen.getByRole("radio", { name: "Off" }).getAttribute("aria-checked")).toBe("false");
    expect((screen.getByRole("radio", { name: "Off" }) as HTMLButtonElement).disabled).toBe(true);
    expect(err).toHaveBeenCalledWith("scout.editor.mode_missing", { bucketId: "b-support" });
    err.mockRestore();
  });

  it("disables Automatic with the reason when the bucket cannot be enforced", () => {
    const state = real();
    state.buckets.buckets.find(b => b.id === "b-support")!.steps.push({ id: "s-x", kind: "file_ticket", label: "File a ticket" });
    detail(fakeAuto([row()]), state);
    expect((screen.getByRole("radio", { name: /Automatic/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("automatic-reason").textContent).toContain("File a ticket");
    expect((screen.getByRole("radio", { name: /Baby monitor/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("sample data shows disabled controls with a hint and never calls the host", () => {
    detail(undefined);
    const strip = screen.getByTestId("activation-strip");
        expect(screen.getByTestId("auto-hint").textContent).toContain("Sample data");
    expect((within(strip).getByRole("radio", { name: /Baby monitor/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(api.state).not.toHaveBeenCalled(); expect(api.activate).not.toHaveBeenCalled();
  });

  it("start in training re-fetches state, passes current_revision and reports success only after the host answers", async () => {
    api.state.mockResolvedValue({ buckets: [row({ current_revision: "rev-9" })] });
    api.activate.mockResolvedValue({ bucket_id: "b-support", revision: "rev-9", mode: "training", enforcement: "enforced" });
    const applied = vi.fn();
    function Harness() {
      const auto = useScoutAuto({ enabled: true, onModeApplied: applied });
      return auto ? <ActivationStrip bucket={real().buckets.buckets.find(b => b.id === "b-support")!} sources={real().items.sources} auto={auto} /> : null;
    }
    render(<Harness />);
    await waitFor(() => expect((screen.getByRole("radio", { name: /Baby monitor/ }) as HTMLButtonElement).disabled).toBe(false));
    api.state.mockClear();
    api.state.mockResolvedValue({ buckets: [row({ current_revision: "rev-9", mode: "training", revision: "rev-9" })] });
    fireEvent.click(screen.getByRole("radio", { name: /Baby monitor/ }));
    expect(screen.queryByText("Rule set · Baby monitor")).toBeNull();
    await screen.findByText("Rule set · Baby monitor");
    expect(api.activate).toHaveBeenCalledWith({ bucket_id: "b-support", mode: "training", revision: "rev-9" });
    expect(applied).toHaveBeenCalledWith("b-support", "training");
    await waitFor(() => expect(screen.getByRole("radio", { name: /Baby monitor/ }).getAttribute("aria-checked")).toBe("true"));
  });

  it("shows the host's error, refreshes, and does not change the file flag", async () => {
    api.state.mockResolvedValue({ buckets: [row()] });
    api.activate.mockRejectedValue(new Error("Bucket changed since you reviewed it (revision rev-3); review the current version"));
    const applied = vi.fn();
    function Harness() {
      const auto = useScoutAuto({ enabled: true, onModeApplied: applied });
      return auto ? <ActivationStrip bucket={real().buckets.buckets.find(b => b.id === "b-support")!} sources={real().items.sources} auto={auto} /> : null;
    }
    render(<Harness />);
    await waitFor(() => expect((screen.getByRole("radio", { name: /Baby monitor/ }) as HTMLButtonElement).disabled).toBe(false));
    const before = api.state.mock.calls.length;
    fireEvent.click(screen.getByRole("radio", { name: /Baby monitor/ }));
    const err = await screen.findByRole("alert");
    expect(err.textContent).toContain("Bucket changed since you reviewed it");
    expect(applied).not.toHaveBeenCalled();
    expect(api.state.mock.calls.length).toBeGreaterThan(before + 1); // fetched before activating, refreshed after the error
  });
});


describe("mode control", () => {
  it("is a radiogroup with the current mode checked, explains it, and calls the host per option", async () => {
    const auto = fakeAuto([row()]);
    const state = structuredClone(real());
    const b = state.buckets.buckets.find(x => x.id === "b-support")!;
    b.steps = []; b.sourceIds = b.sourceIds.filter(id => automaticBlockers({ ...b, sourceIds: [id] }, state.items.sources).length === 0);
    expect(automaticBlockers(b, state.items.sources)).toEqual([]);
    detail(auto, state);
    const group = screen.getByRole("radiogroup", { name: "Mode" });
    expect(within(group).getAllByRole("radio").map(r => r.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect(within(group).queryByText("Recommended")).toBeNull();
    expect(screen.getByTestId("mode-explain").textContent).toContain("Not running. Nothing happens to new mail.");
    fireEvent.click(within(group).getByRole("radio", { name: /Baby monitor/ }));
    await waitFor(() => expect(auto.activate).toHaveBeenCalledWith("b-support", "training"));
    fireEvent.click(within(group).getByRole("radio", { name: /Automatic/ }));
    await waitFor(() => expect(auto.activate).toHaveBeenCalledWith("b-support", "automatic"));
  });
  it("Off calls the draft path and arrow keys move focus", async () => {
    const auto = fakeAuto([row({ mode: "training", revision: "rev-2" })]);
    detail(auto, real());
    const bm = screen.getByRole("radio", { name: /Baby monitor/ });
    bm.focus();
    fireEvent.keyDown(bm, { key: "ArrowRight" });
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Off" })); // Automatic is blocked here, so the arrow wraps past it
    fireEvent.click(screen.getByRole("radio", { name: "Off" }));
    await waitFor(() => expect(auto.activate).toHaveBeenCalledWith("b-support", "draft"));
  });
  it("disables Automatic with the reason as tooltip when blocked", () => {
    const state = real();
    state.buckets.buckets.find(b => b.id === "b-support")!.steps.push({ id: "s-x", kind: "file_ticket", label: "File a ticket" });
    detail(fakeAuto([row()]), state);
    const r = screen.getByRole("radio", { name: /Automatic/ }) as HTMLButtonElement;
    expect(r.disabled).toBe(true);
    expect(r.title).toContain("File a ticket");
  });
});

describe("automaticBlockers", () => {
  it("flags unsupported steps, sources without an adapter and empty sources", () => {
    const s = real();
    const b = { ...s.buckets.buckets[0]!, sourceIds: [], steps: [{ id: "x", kind: "custom" as const, label: "Do it" }] };
    const out = automaticBlockers(b, s.items.sources);
    expect(out.some(m => m.includes("no sources"))).toBe(true);
    expect(out.some(m => m.includes("Do it"))).toBe(true);
  });
});

describe("baby monitor readiness", () => {
  const NOW = 1_800_000_000_000;
  const decided = (n: number, state: "executed" | "rejected") => Array.from({ length: n }, (_, i) => ({ id: `${state}${i}`, item_id: `i${i}`, state, decided_by: "user", decided_at: NOW - 1000, created_at: NOW - 2000 }));
  const strip = (proposals: unknown[], mode: "training" | "automatic" = "training") => {
    const state = real();
    const bucket = state.buckets.buckets.find(b => b.id === "b-support")!;
    const proposalsApi = { proposals: vi.fn(async () => ({ proposals })) } as never;
    render(<ActivationStrip bucket={bucket} sources={state.items.sources} auto={fakeAuto([row({ mode, revision: "rev-2" })])} items={[]} proposalsApi={proposalsApi} now={() => NOW} />);
    return proposalsApi as unknown as { proposals: ReturnType<typeof vi.fn> };
  };
  it("shows the rate and a green Ready for automatic hint at 10+ decisions and 90%+", async () => {
    const a = strip([...decided(18, "executed"), ...decided(2, "rejected")]);
    expect(await screen.findByText("You approved 18 of 20 (90%)")).toBeTruthy();
    expect(screen.getByTestId("ready-for-automatic").textContent).toBe("Ready for automatic");
    expect(a.proposals).toHaveBeenCalledWith({ bucket_id: "b-support" });
  });
  it("says to approve at least 10 when nothing is decided", async () => {
    strip([]);
    expect(await screen.findByText("Approve at least 10 to see if it's ready")).toBeTruthy();
    expect(screen.queryByTestId("ready-for-automatic")).toBeNull();
  });
  it("does not load or show readiness outside baby monitor mode", () => {
    const a = strip([], "automatic");
    expect(a.proposals).not.toHaveBeenCalled();
    expect(screen.queryByTestId("readiness")).toBeNull();
  });
});
