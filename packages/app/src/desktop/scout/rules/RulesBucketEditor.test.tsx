import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./SkillStepPanel", () => ({ SkillStepPanel: () => <div data-testid="skill-panel" /> }));

import { fixtureState } from "../fixture";
import type { Bucket } from "../types";
import type { ScoutAuto } from "../buckets/auto-model";
import { RulesBucketEditor } from "./RulesBucketEditor";
import { LEGACY_DRAFT_PLACEHOLDER } from "../buckets/editor-model";
import { makeProposal } from "../fixture-proposals";

// jsdom lacks these; Radix menus and tooltips measure with ResizeObserver and use pointer-capture / scrollIntoView.
class RO { observe() {} unobserve() {} disconnect() {} }
vi.stubGlobal("ResizeObserver", RO);
Object.assign(Element.prototype, { hasPointerCapture: () => false, setPointerCapture: () => {}, releasePointerCapture: () => {}, scrollIntoView: () => {} });


beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

/** Like the real page: every edit is saved, the bucket prop updates, (the host keeps the bucket running, so no warning appears). */
function Harness({ initial, saved }: { initial: Bucket; saved: Bucket[] }) {
  const [bucket, setBucket] = useState(initial);
  const auto = { loaded: true, canActivate: true, buckets: { [bucket.id]: { bucket_id: bucket.id, mode: "training", paused: false } }, refresh: async () => {}, activate: vi.fn(), pause: vi.fn() } as unknown as ScoutAuto;
  return <RulesBucketEditor state={fixtureState()} bucket={bucket} auto={auto} onApprove={vi.fn()} onDismiss={vi.fn()}
    onChange={b => { saved.push(b); setBucket(b); }} />;
}
const noteBucket = (): Bucket => {
  const b = fixtureState().buckets.buckets.find(x => x.id === "b-support")!;
  return { ...b, sourceIds: [], steps: [{ id: "n1", kind: "update_note", label: "Keep a note updated", detail: "" }] };
};

/** The first inbox choice of the Inbox card (shown only while the bucket has no inbox yet: the picker is a radio group). */
const firstInbox = () => within(screen.getByRole("radiogroup", { name: "Inbox for this bucket" })).getAllByRole("radio")[0]!;

describe("one click works right after editing a field", () => {
  it("saves the instructions on blur and the next Add source click lands once, keeping both edits", async () => {
    const user = userEvent.setup();
    const saved: Bucket[] = [];
    render(<Harness initial={noteBucket()} saved={saved} />);
    await user.type(screen.getByLabelText("Instructions"), "keep receipts");
    await user.click(firstInbox());
    expect(saved).toHaveLength(2);
    const last = saved[saved.length - 1];
    expect(last.steps[0].detail).toBe("keep receipts");
    expect(last.sourceIds).toHaveLength(1);
    expect(screen.queryByTestId("stale-banner")).toBeNull();
  });
  it("autosaves shortly after typing stops, before any click, so the layout shift is not under the click", async () => {
    vi.useFakeTimers();
    try {
      const saved: Bucket[] = [];
      render(<Harness initial={noteBucket()} saved={saved} />);
      fireEvent.change(screen.getByLabelText("Instructions"), { target: { value: "keep receipts" } });
      expect(saved).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(700);
      expect(saved).toHaveLength(1);
      expect(screen.queryByTestId("stale-banner")).toBeNull();
      // The saved text is not clobbered while the field still has focus and the user keeps typing.
      expect((screen.getByLabelText("Instructions") as HTMLTextAreaElement).value).toBe("keep receipts");
    } finally { vi.useRealTimers(); }
  });
  it("holds the blur save while the pointer is down and flushes it once on pointerup, so the click lands once", async () => {
    const saved: Bucket[] = [];
    render(<Harness initial={noteBucket()} saved={saved} />);
    const area = screen.getByLabelText("Instructions");
    const chip = firstInbox();
    fireEvent.focus(area);
    fireEvent.change(area, { target: { value: "keep receipts" } });
    fireEvent.pointerDown(chip);
    fireEvent.blur(area);
    expect(saved).toHaveLength(0);
    expect(screen.queryByTestId("stale-banner")).toBeNull();
    fireEvent.pointerUp(chip);
    expect(saved).toHaveLength(1);
    expect(saved[0].steps[0].detail).toBe("keep receipts");
    await userEvent.setup().click(chip);
    expect(saved).toHaveLength(2);
    expect(saved[1].steps[0].detail).toBe("keep receipts");
    expect(saved[1].sourceIds).toHaveLength(1);
  });
});

describe("compact add menus", () => {
  const setup = (bucket: Bucket = fixtureState().buckets.buckets.find(b => b.id === "b-support")!) => {
    const onChange = vi.fn<(b: Bucket) => void>();
    const state = fixtureState();
    render(<RulesBucketEditor state={state} bucket={bucket} onChange={onChange} onApprove={vi.fn()} onDismiss={vi.fn()} />);
    return { onChange, state, bucket };
  };
  it("an existing bucket shows its one inbox read-only with the origin: no checkboxes, no radios", () => {
    const { bucket, state } = setup();
    expect(screen.queryByRole("button", { name: "Add source" })).toBeNull();
    const card = screen.getByTestId("bucket-inboxes");
    expect(within(card).queryAllByRole("checkbox")).toHaveLength(0);
    expect(within(card).queryAllByRole("radio")).toHaveLength(0);
    const held = state.items.sources.find(s => s.id === bucket.sourceIds[0])!;
    expect(screen.getByTestId("bucket-inbox-line").textContent).toBe(`Inbox: ${held.nickname ?? held.label}`);
    expect(screen.getByTestId("bucket-inbox-origin").textContent).toMatch(/^via /);
  });
  it("a bucket with no inbox yet offers every active inbox as a single choice, with the origin; picking one saves exactly that one", async () => {
    const user = userEvent.setup();
    const { onChange, state } = setup({ ...fixtureState().buckets.buckets.find(b => b.id === "b-support")!, sourceIds: [] });
    const active = state.items.sources.filter(s => !s.paused && !s.removed);
    const radios = within(screen.getByRole("radiogroup", { name: "Inbox for this bucket" })).getAllByRole("radio");
    expect(radios).toHaveLength(active.length);
    expect(screen.getByTestId(`source-${active[0]!.id}`).textContent).toMatch(/via /);
    await user.click(radios[1]!);
    expect(onChange.mock.calls.at(-1)![0]!.sourceIds).toEqual([active[1]!.id]);
  });
  it("a stale bucket that still lists several inboxes shows only the first, still read-only", () => {
    const state = fixtureState();
    const b = state.buckets.buckets.find(x => x.id === "b-support")!;
    setup({ ...b, sourceIds: state.items.sources.map(s => s.id) });
    expect(within(screen.getByTestId("bucket-inboxes")).queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.getByTestId("bucket-header-inboxes").querySelectorAll(".ibf-chip")).toHaveLength(1);
  });
  it("Add step lists every supported step by label, works from the keyboard, and Escape closes the menu", async () => {
    const user = userEvent.setup();
    const { onChange, bucket } = setup();
    const trigger = screen.getByRole("button", { name: "Add step" });
    trigger.focus();
    await user.keyboard("{Enter}");
    const items = await screen.findAllByRole("menuitem");
    expect(items.length).toBeGreaterThanOrEqual(10);
    expect(items.map(i => i.textContent)).toContain("Archive");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    await user.click(trigger);
    await user.click(await screen.findByRole("menuitem", { name: "Archive" }));
    const next = onChange.mock.calls.at(-1)![0]!;
    expect(next.steps).toHaveLength(bucket.steps.length + 1);
    expect(next.steps.at(-1)!.kind).toBe("archive");
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("name validation", () => {
  it("an empty name is not saved and says why; typing a name clears it and saves", () => {
    const onChange = vi.fn<(b: Bucket) => void>();
    const onNameError = vi.fn();
    const state = fixtureState();
    const bucket = state.buckets.buckets.find(b => b.id === "b-support")!;
    render(<RulesBucketEditor state={state} bucket={bucket} onChange={onChange} onApprove={vi.fn()} onDismiss={vi.fn()} onNameError={onNameError} />);
    const name = screen.getByLabelText("Bucket name") as HTMLInputElement;
    fireEvent.change(name, { target: { value: "  " } });
    fireEvent.blur(name);
    expect(screen.getByTestId("name-required").textContent).toMatch(/empty/);
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(onChange).not.toHaveBeenCalled();
    expect(onNameError).toHaveBeenLastCalledWith(expect.stringMatching(/empty/));
    fireEvent.change(name, { target: { value: "Renamed" } });
    expect(screen.queryByTestId("name-required")).toBeNull();
    fireEvent.blur(name);
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ name: "Renamed" }));
    expect(onNameError).toHaveBeenLastCalledWith(undefined);
  });
});

describe("unassigned bucket", () => {
  it("warns that no email account is assigned (never 'Any source'), keeps the inbox picker, and disables Baby monitor and Automatic", () => {
    render(<Harness initial={noteBucket()} saved={[]} />);
    expect(screen.getByTestId("no-account-warning").textContent).toBe("No email account assigned. This bucket cannot run until you pick one.");
    expect(screen.queryByText(/Any source/)).toBeNull();
    expect(screen.getByRole("radiogroup", { name: "Inbox for this bucket" })).toBeTruthy();
    expect((screen.getByRole("radio", { name: /Baby monitor/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("radio", { name: /Automatic/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("note section with a pending Baby monitor update", () => {
  const pendingNote = () => makeProposal({ id: "pn1", item_id: "note:note-b-support-n1", bucket_id: "b-support", actions: [{ step_id: "n1", kind: "update_note", tool: null, support: "internal", account: null, destination: null, args: { note_markdown: "- x" }, args_hash: "h" }] });
  const renderEditor = (proposals: ReturnType<typeof pendingNote>[], onReviewProposals?: () => void) => render(
    <RulesBucketEditor state={fixtureState()} bucket={noteBucket()} proposals={proposals} onReviewProposals={onReviewProposals} onApprove={vi.fn()} onDismiss={vi.fn()} onChange={vi.fn()} />);
  it("says a proposed update is waiting and the button goes to the to-check list", () => {
    const go = vi.fn();
    renderEditor([pendingNote()], go);
    const box = within(screen.getByTestId("note-pending-n1"));
    expect(box.getByText("A proposed update is waiting for your approval.")).toBeTruthy();
    fireEvent.click(box.getByRole("button", { name: "Review proposed update" }));
    expect(go).toHaveBeenCalledTimes(1);
  });
  it("shows nothing when there is no pending update for this note, or it was already decided", () => {
    renderEditor([]);
    expect(screen.queryByTestId("note-pending-n1")).toBeNull();
    cleanup();
    renderEditor([{ ...pendingNote(), state: "rejected" }]);
    expect(screen.queryByTestId("note-pending-n1")).toBeNull();
  });
});

describe("label and draft-reply steps are configurable", () => {
  const base = () => ({ ...noteBucket(), steps: [] as Bucket["steps"] });
  const withSteps = (steps: Bucket["steps"]): Bucket => ({ ...base(), steps });
  it("the label step has a Label name field bound to its detail, and says so when empty", () => {
    const saved: Bucket[] = [];
    const stepErrors = vi.fn();
    const Wrap = () => { const [b, setB] = useState(withSteps([{ id: "l1", kind: "label", label: "Add label" }])); return <RulesBucketEditor state={fixtureState()} bucket={b} onStepErrors={stepErrors} onApprove={vi.fn()} onDismiss={vi.fn()} onChange={n => { saved.push(n); setB(n); }} />; };
    render(<Wrap />);
    expect(screen.getByTestId("label-required-l1").textContent).toBe('Step "Add label": Enter the label name');
    expect(stepErrors).toHaveBeenLastCalledWith(['Step "Add label": Enter the label name']);
    const box = screen.getByLabelText("Label name");
    fireEvent.change(box, { target: { value: "Receipts" } });
    fireEvent.blur(box);
    expect(saved.at(-1)!.steps[0]!.detail).toBe("Receipts");
    expect(screen.queryByTestId("label-required-l1")).toBeNull();
    expect(stepErrors).toHaveBeenLastCalledWith([]);
  });
  it("the draft step has a Reply text textarea, the old placeholder reads as empty, and the Gmail-drafts helper shows", () => {
    const saved: Bucket[] = [];
    render(<RulesBucketEditor state={fixtureState()} bucket={withSteps([{ id: "d1", kind: "draft_reply", label: "Draft a reply", detail: LEGACY_DRAFT_PLACEHOLDER }])} onApprove={vi.fn()} onDismiss={vi.fn()} onChange={n => saved.push(n)} />);
    const box = screen.getByLabelText("Reply text") as HTMLTextAreaElement;
    expect(box.tagName).toBe("TEXTAREA");
    expect(box.value).toBe("");
    expect(screen.getByText(/saved to your Gmail drafts/i)).toBeTruthy();
    expect(screen.getByTestId("draft_reply-required-d1").textContent).toBe('Step "Draft a reply": Write the reply text');
    fireEvent.change(box, { target: { value: "Thanks, on it." } });
    fireEvent.blur(box);
    expect(saved.at(-1)!.steps[0]!.detail).toBe("Thanks, on it.");
  });
  it("a disabled unconfigured step is not reported", () => {
    const stepErrors = vi.fn();
    render(<RulesBucketEditor state={fixtureState()} bucket={withSteps([{ id: "l1", kind: "label", label: "Add label", enabled: false }])} onStepErrors={stepErrors} onApprove={vi.fn()} onDismiss={vi.fn()} onChange={vi.fn()} />);
    expect(stepErrors).toHaveBeenLastCalledWith([]);
  });
});

describe("steps that need a connected mail service", () => {
  const withSource = (patch: { serviceId?: string }) => { const st = fixtureState(); const src = { ...st.items.sources.find(x => x.kind === "gmail")!, serviceId: undefined, ...patch }; return { state: { ...st, items: { ...st.items, sources: st.items.sources.map(x => (x.id === src.id ? src : x)) } }, src }; };
  it("the Add step menu offers every step; a services-connected Gmail source disables nothing, and nothing says Not available yet", async () => {
    const { state, src } = withSource({ serviceId: "svc-1" });
    const bucket: Bucket = { ...noteBucket(), sourceIds: [src.id], steps: [] };
    render(<RulesBucketEditor state={state} bucket={bucket} onApprove={vi.fn()} onDismiss={vi.fn()} onChange={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Add step" }));
    for (const name of [/^Notify me/, /^Snooze until/, /^Read thread/, /^Match issue/, /^Send/, /^Forward/]) {
      const item = await screen.findByRole("menuitem", { name });
      expect(item.getAttribute("data-disabled"), String(name)).toBeNull();
      expect(item.textContent).not.toMatch(/Not available/);
    }
    // Send and Forward say in the menu itself that they always wait for the owner's OK; the other steps do not.
    expect((await screen.findByRole("menuitem", { name: /^Send/ })).textContent).toMatch(/always waits for your OK/);
    expect((await screen.findByRole("menuitem", { name: /^Forward/ })).textContent).toMatch(/always waits for your OK/);
    expect((await screen.findByRole("menuitem", { name: /^Notify me/ })).textContent).not.toMatch(/waits for your OK/);
  });
  it("a Gmail account read through an agent disables read thread, send and forward with the reason naming it, and keeps the rest", async () => {
    const { state, src } = withSource({});
    const bucket: Bucket = { ...noteBucket(), sourceIds: [src.id], steps: [] };
    render(<RulesBucketEditor state={state} bucket={bucket} onApprove={vi.fn()} onDismiss={vi.fn()} onChange={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Add step" }));
    for (const [name, tail] of [[/^Read thread/, "cannot read its thread itself"], [/^Send/, "cannot send mail from it"], [/^Forward/, "cannot forward mail from it"]] as const) {
      const item = await screen.findByRole("menuitem", { name });
      expect(item.getAttribute("data-disabled")).not.toBeNull();
      expect(item.textContent).toMatch(/Not available for .*read through an agent, not a connected mail service/);
      expect(item.textContent).toContain(tail);
    }
    for (const name of [/^Notify me/, /^Snooze until/, /^Match issue/]) expect((await screen.findByRole("menuitem", { name })).getAttribute("data-disabled")).toBeNull();
  });
  it("an existing send step on such an account shows the warning, one on a connected account does not", () => {
    const bucket = (src: { id: string }): Bucket => ({ ...noteBucket(), sourceIds: [src.id], steps: [{ id: "s1", kind: "send", label: "Send", detail: "Thanks" }, { id: "n1", kind: "notify", label: "Notify me" }] });
    const bad = withSource({});
    const { unmount } = render(<RulesBucketEditor state={bad.state} bucket={bucket(bad.src)} onApprove={vi.fn()} onDismiss={vi.fn()} onChange={vi.fn()} />);
    expect(screen.getByTestId("step-unavailable-s1").textContent).toMatch(/^Not available for /);
    expect(screen.queryByTestId("step-unavailable-n1")).toBeNull();
    unmount();
    const ok = withSource({ serviceId: "svc-1" });
    render(<RulesBucketEditor state={ok.state} bucket={bucket(ok.src)} onApprove={vi.fn()} onDismiss={vi.fn()} onChange={vi.fn()} />);
    expect(screen.queryByTestId("step-unavailable-s1")).toBeNull();
  });
});

describe("snooze, send and forward step rows", () => {
  const show = (steps: Bucket["steps"]) => { const st = fixtureState(); const src = { ...st.items.sources.find(x => x.kind === "gmail")!, serviceId: "svc-1" }; const state = { ...st, items: { ...st.items, sources: st.items.sources.map(x => (x.id === src.id ? src : x)) } }; const onChange = vi.fn<(b: Bucket) => void>(); render(<RulesBucketEditor state={state} bucket={{ ...noteBucket(), sourceIds: [src.id], steps }} onApprove={vi.fn()} onDismiss={vi.fn()} onChange={onChange} />); return onChange; };
  it("snooze shows the rule select, the Scout-only note, and a date input only for a specific time", () => {
    show([{ id: "z1", kind: "snooze", label: "Snooze until", snoozeRule: "tomorrow_morning" }]);
    const row = screen.getByTestId("step-z1");
    expect(within(row).getByRole("combobox")).toHaveProperty("value", "tomorrow_morning");
    expect(within(row).getByText(/Scout only: the email stays in your inbox/)).toBeTruthy();
    expect(row.querySelector("input[type=datetime-local]")).toBeNull();
  });
  it("snooze with a specific time past shows the future-date error; picking a rule saves it", () => {
    const onChange = show([{ id: "z1", kind: "snooze", label: "Snooze until", snoozeRule: "at", snoozeAt: 1000 }]);
    const row = screen.getByTestId("step-z1");
    expect(row.querySelector("input[type=datetime-local]")).not.toBeNull();
    expect(within(row).getByRole("alert").textContent).toMatch(/future/);
    fireEvent.change(within(row).getByRole("combobox"), { target: { value: "next_week" } });
    expect(onChange.mock.calls.at(-1)![0].steps[0]).toMatchObject({ snoozeRule: "next_week" });
  });
  it("shows the skill safeguard line on the Status card only when the bucket has a use skill step", () => {
    const line = "A skill can read and prepare, but anything it sends or changes outside Freddai waits for your OK.";
    show([{ id: "u1", kind: "use_skill", label: "Use a skill", detail: "" }]);
    expect(screen.getByTestId("status-card").textContent).toContain(line);
    cleanup();
    show([{ id: "s1", kind: "send", label: "Send", detail: "" }]);
    expect(screen.getByTestId("status-card").textContent).not.toContain(line);
  });
  it("send says it always waits for your OK, asks for text, and accepts a preceding Draft a reply step", () => {
    show([{ id: "s1", kind: "send", label: "Send", detail: "" }]);
    expect(screen.getByTestId("send-waits-s1").textContent).toMatch(/always waits for your OK/);
    expect(screen.getByTestId("send-required-s1")).toBeTruthy();
    cleanup();
    show([{ id: "d1", kind: "draft_reply", label: "Draft a reply", detail: "Hi" }, { id: "s1", kind: "send", label: "Send", detail: "" }]);
    expect(screen.queryByTestId("send-required-s1")).toBeNull();
    expect(screen.getByTestId("send-uses-draft-s1").textContent).toBe("Uses the text of the Draft a reply step above");
  });
  it("forward needs a recipient with an @, and saves the parsed addresses", () => {
    const onChange = show([{ id: "f1", kind: "forward", label: "Forward", recipients: [] }]);
    expect(screen.getByTestId("forward-required-f1").textContent).toMatch(/at least one recipient/);
    expect(screen.getByTestId("forward-waits-f1").textContent).toMatch(/always waits for your OK/);
    const box = screen.getByLabelText("Forward to");
    fireEvent.change(box, { target: { value: "a@x.com, b@y.com\nc@z.com" } });
    fireEvent.blur(box);
    expect(onChange.mock.calls.at(-1)![0].steps[0].recipients).toEqual(["a@x.com", "b@y.com", "c@z.com"]);
  });
});


describe("the header names the bucket's one inbox", () => {
  const withIds = (ids: string[]): Bucket => ({ ...noteBucket(), sourceIds: ids });
  it("shows one chip for a Slack inbox, and the When line agrees", () => {
    render(<Harness initial={withIds(["src-slack-rs"])} saved={[]} />);
    const chips = [...screen.getByTestId("bucket-header-inboxes").querySelectorAll(".ibf-chip")].map(c => c.textContent);
    expect(chips).toEqual(["Slack · Recursive"]);
    expect(screen.getByTestId("when-summary").textContent).toBe("A new item arrives in Slack · Recursive.");
  });
  it("says so when the one inbox was removed", () => {
    render(<Harness initial={withIds(["src-gone"])} saved={[]} />);
    expect(screen.getByTestId("header-inboxes-removed").textContent).toBe("1 removed inbox");
  });
  it("shows no inbox chosen for a bucket that has none", () => {
    render(<Harness initial={withIds([])} saved={[]} />);
    expect(screen.getByTestId("bucket-header-inboxes").textContent).toBe("No inbox chosen");
  });
});

describe("Only after marked as read", () => {
  const bucket = () => ({ ...fixtureState().buckets.buckets.find(x => x.id === "b-support")!, onlyAfterRead: undefined } as Bucket);
  it("renders off for a bucket without the flag, with an accessible name and the helper line", () => {
    render(<Harness initial={bucket()} saved={[]} />);
    const sw = screen.getByRole("switch", { name: "Only after marked as read" });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(sw).toBe(screen.getByTestId("only-after-read"));
    expect(screen.getByText("Mail-changing steps and the feed wait until you've read the message. Notifications still arrive right away.")).toBeTruthy();
  });
  it("clicking toggles on with only that field changed, clicking the label text toggles it off", async () => {
    const user = userEvent.setup();
    const saved: Bucket[] = [];
    const initial = bucket();
    render(<Harness initial={initial} saved={saved} />);
    await user.click(screen.getByTestId("only-after-read"));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toEqual({ ...initial, onlyAfterRead: true });
    expect(screen.getByTestId("only-after-read").getAttribute("aria-checked")).toBe("true");
    await user.click(screen.getByText("Only after marked as read"));
    expect(saved).toHaveLength(2);
    expect(saved[1]).toEqual({ ...initial, onlyAfterRead: false });
  });
  it("renders checked when the bucket has it on", () => {
    render(<Harness initial={{ ...bucket(), onlyAfterRead: true }} saved={[]} />);
    expect(screen.getByTestId("only-after-read").getAttribute("aria-checked")).toBe("true");
  });
});
