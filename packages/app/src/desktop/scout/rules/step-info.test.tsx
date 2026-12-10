import userEvent from "@testing-library/user-event";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./SkillStepPanel", () => ({ SkillStepPanel: () => <div data-testid="skill-panel" /> }));

import { fixtureState } from "../fixture";
import { STEP_INFO } from "../buckets/step-info";
import { SUPPORTED_STEPS } from "../buckets/auto-model";
import type { Bucket } from "../types";
import { RulesBucketEditor } from "./RulesBucketEditor";

// jsdom lacks these; Radix menus and tooltips measure with ResizeObserver and use pointer-capture / scrollIntoView.
class RO { observe() {} unobserve() {} disconnect() {} }
vi.stubGlobal("ResizeObserver", RO);
Object.assign(Element.prototype, { hasPointerCapture: () => false, setPointerCapture: () => {}, releasePointerCapture: () => {}, scrollIntoView: () => {} });


beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

function setup() {
  const state = fixtureState();
  const bucket = state.buckets.buckets.find(b => b.id === "b-support")!;
  const onChange = vi.fn<(b: Bucket) => void>();
  render(<RulesBucketEditor state={state} bucket={bucket} onChange={onChange} onApprove={vi.fn()} onDismiss={vi.fn()} />);
  return { bucket, onChange };
}
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe("Step info card", () => {
  it("the Use a skill step explains the safeguard once", () => {
    const line = "A skill can read and prepare, but anything it sends or changes outside Freddai waits for your OK.";
    expect(STEP_INFO.use_skill.note!.split(line).length - 1).toBe(1);
  });
  it("every step type has non-empty info", () => {
    for (const [kind, info] of Object.entries(STEP_INFO)) {
      expect(info.what.trim(), kind).not.toBe("");
      expect(info.where.trim(), kind).not.toBe("");
      expect(`${info.what}${info.where}${info.note ?? ""}`, kind).not.toMatch(/—/);
    }
    for (const k of SUPPORTED_STEPS) expect(STEP_INFO[k as keyof typeof STEP_INFO], k).toBeTruthy();
  });

  it("the Add step menu lists each step with its explanation as a tooltip, and picking one adds it", async () => {
    const { onChange, bucket } = setup();
    vi.useRealTimers();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Add step" }));
    const item = await screen.findByRole("menuitem", { name: "Log it" });
    expect(item.getAttribute("title")).toBe(STEP_INFO.log.what);
    await user.click(item);
    const next = onChange.mock.calls.at(-1)![0];
    expect(next.steps.length).toBe(bucket.steps.length + 1);
    expect(next.steps.at(-1)!.kind).toBe("log");
  });

  it("hovering a step name in a row shows that step's card", () => {
    const { bucket } = setup();
    const step = bucket.steps[0]!;
    const row = screen.getByTestId(`step-${step.id}`);
    const name = within(row).getByText(step.label);
    fireEvent.pointerEnter(name); wait(300);
    const card = screen.getByTestId("step-info-card");
    expect(card.textContent).toContain(STEP_INFO[step.kind].what);
    fireEvent.pointerDown(within(row).getByRole("button", { name: /Drag/ }));
    expect(screen.queryByTestId("step-info-card")).toBeNull();
  });
});

describe("Feed step", () => {
  const feedBucket = (steps: Bucket["steps"]): Bucket => ({ ...fixtureState().buckets.buckets.find(b => b.id === "b-support")!, sourceIds: [], steps });
  it("is in STEP_INFO and the Add step menu", async () => {
    expect(STEP_INFO.feed.what).toMatch(/Feed/);
    const state = fixtureState(); const bucket = feedBucket([]);
    render(<RulesBucketEditor state={state} bucket={bucket} onChange={vi.fn()} onApprove={vi.fn()} onDismiss={vi.fn()} />);
    vi.useRealTimers();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Add step" }));
    expect(await screen.findByRole("menuitem", { name: "Show in Feed" })).toBeTruthy();
  });
  it("the highlight field writes the step's detail", () => {
    const onChange = vi.fn<(b: Bucket) => void>();
    render(<RulesBucketEditor state={fixtureState()} bucket={feedBucket([{ id: "f1", kind: "feed", label: "Show in Feed", detail: "" }])} onChange={onChange} onApprove={vi.fn()} onDismiss={vi.fn()} />);
    const box = screen.getByLabelText("What to highlight");
    expect((box as HTMLTextAreaElement).placeholder).toMatch(/amounts due/);
    fireEvent.change(box, { target: { value: "amounts due" } });
    fireEvent.blur(box);
    expect(onChange.mock.calls.at(-1)![0].steps[0]!.detail).toBe("amounts due");
  });
  it("hints to add Archive when missing, with a one-click add; no hint once there is one", () => {
    const onChange = vi.fn<(b: Bucket) => void>();
    const { unmount } = render(<RulesBucketEditor state={fixtureState()} bucket={feedBucket([{ id: "f1", kind: "feed", label: "Show in Feed" }])} onChange={onChange} onApprove={vi.fn()} onDismiss={vi.fn()} />);
    expect(screen.getByTestId("feed-archive-hint-f1").textContent).toMatch(/Add an Archive step so these skip your inbox/);
    fireEvent.click(screen.getByRole("button", { name: "Add Archive step" }));
    expect(onChange.mock.calls.at(-1)![0].steps.map(s => s.kind)).toEqual(["feed", "archive"]);
    unmount();
    render(<RulesBucketEditor state={fixtureState()} bucket={feedBucket([{ id: "f1", kind: "feed", label: "Show in Feed" }, { id: "a1", kind: "archive", label: "Archive" }])} onChange={vi.fn()} onApprove={vi.fn()} onDismiss={vi.fn()} />);
    expect(screen.queryByTestId("feed-archive-hint-f1")).toBeNull();
  });
});
