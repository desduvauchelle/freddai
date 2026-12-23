// @vitest-environment jsdom
import { createElement, memo, type ComponentType, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flatAllView } from "./test-view";
import { NOW, testCheck, testState } from "./test-state";
import type { Item, ScoutState } from "../types";

// A row renders exactly one InboxChip and one CheckCell, so their render counts are the row and cell render counts. Both wrappers keep whatever React.memo the real
// component has (the wrapper is memoised with the same comparer only if the real one is), so removing the production memo makes these counts, and the tests, fail.
const counts = vi.hoisted(() => ({ chip: 0, cell: 0 }));
function counted<P extends object>(Real: unknown, bump: () => void): ComponentType<P> {
  const memoised = typeof Real === "object" && Real !== null && "type" in Real;
  const Inner = (memoised ? (Real as { type: ComponentType<P> }).type : Real) as ComponentType<P>;
  const Counted = (p: P) => { bump(); return createElement(Inner, p); };
  return memoised ? memo(Counted, (Real as { compare?: ((a: P, b: P) => boolean) | null }).compare ?? undefined) as unknown as ComponentType<P> : Counted;
}
vi.mock("../InboxFilter", async importOriginal => {
  const actual = await importOriginal<typeof import("../InboxFilter")>();
  return { ...actual, InboxChip: counted(actual.InboxChip, () => { counts.chip++; }) };
});
vi.mock("./CheckCell", async importOriginal => {
  const actual = await importOriginal<typeof import("./CheckCell")>();
  return { ...actual, CheckCell: counted(actual.CheckCell, () => { counts.cell++; }) };
});
import { InflowInbox } from "./InflowInbox";
import { InboxFilter, InboxScopeProvider, useInboxFilterState } from "../InboxFilter";

function Scoped({ state: st, children }: { state: ScoutState; children: ReactNode }) {
  const scope = useInboxFilterState(st.items.sources);
  return <InboxScopeProvider value={scope}><InboxFilter />{children}</InboxScopeProvider>;
}
const ROWS = 50;
const mail = (n: number, over: Partial<Item> = {}): Item => ({
  id: `m${n}`, sourceId: "s-gmail-lc", type: "email", title: `Subject m${n}`, workspaceId: "w-lc", status: "new", lane: "focus",
  receivedAt: NOW - 3_600_000 - n * 60_000, followThrough: false, pinned: false,
  data: { kind: "notification", app: "x" }, from: { name: `Sender m${n}`, email: `m${n}@x.example` }, preview: `Preview of m${n}`, ...over,
});
const base = Array.from({ length: ROWS }, (_, n) => mail(n));
const stateOf = (items: Item[]): ScoutState => ({ ...testState, items: { ...testState.items, items } });
const first = stateOf(base);

beforeEach(() => { counts.chip = 0; counts.cell = 0; });
afterEach(() => { cleanup(); localStorage.clear(); });

function mount(over: Record<string, unknown> = {}) {
  const props = { now: NOW, check: testCheck, onOpenItem: vi.fn(), onDecision: vi.fn(), onFinish: () => {}, onMoveItem: vi.fn(async () => undefined as string | undefined) };
  const el = (st: ScoutState, extra: Record<string, unknown> = {}) => <Scoped state={st}><InflowInbox state={st} {...props} {...over} {...extra} /></Scoped>;
  const r = render(el(first));
  flatAllView();
  expect(screen.getAllByTestId(/^inbox-row-/)).toHaveLength(ROWS);
  counts.chip = 0; counts.cell = 0;
  return { props, el, ...r };
}
const box = (title: string) => screen.getByRole("checkbox", { name: `Select ${title}` }) as HTMLInputElement;

describe("InflowInbox re-renders", () => {
  it("renders no row and no checkbox cell when the inbox re-renders with the same data (new handler identities)", () => {
    const { el, rerender } = mount();
    for (let n = 0; n < 3; n++) rerender(el(first, { onFinish: () => {}, onDecision: vi.fn() }));
    expect(counts.chip).toBe(0);
    expect(counts.cell).toBe(1 * 3); // only the header's select-all cell (its handler is inline); no row cell
  });

  it("does not render at all when its parent re-renders with the same props", () => {
    const { el, rerender } = mount({ onFinish: undefined });
    const stable = { onFinish: () => {}, onDecision: vi.fn() };
    rerender(el(first, stable));
    counts.chip = 0; counts.cell = 0;
    for (let n = 0; n < 3; n++) rerender(el(first, stable));
    expect(counts.cell).toBe(0); // not even the header cell: the memoised inbox bailed out
    expect(counts.chip).toBe(0);
  });

  it("re-renders only the row whose item changed", () => {
    const { el, rerender } = mount();
    rerender(el(stateOf(base.map(i => (i.id === "m7" ? { ...i, preview: "A new preview" } : i)))));
    expect(counts.chip).toBe(1);
    expect(screen.getByTestId("inbox-row-m7").textContent).toContain("A new preview");
    expect(counts.cell).toBe(1); // the select-all cell (inline handler); the changed row's own cell has the same props, so it bails out
  });

  it("toggling one checkbox re-renders that row and the select-all cell only", () => {
    mount();
    fireEvent.click(box("Subject m3"));
    expect(counts.chip).toBe(1);
    expect(counts.cell).toBe(2); // the row's cell + the header cell (now indeterminate)
    expect(box("Subject m3").checked).toBe(true);
  });
});

describe("InflowInbox behaviour after re-renders", () => {
  it("select-all, the indeterminate header and deselect still work after unrelated re-renders", () => {
    const { el, rerender } = mount();
    const all = () => screen.getByRole("checkbox", { name: "Select all emails" }) as HTMLInputElement;
    rerender(el(first, { onFinish: () => {} }));
    fireEvent.click(box("Subject m1"));
    fireEvent.click(box("Subject m2"));
    rerender(el(first, { onFinish: () => {} }));
    expect(all().indeterminate).toBe(true);
    expect(all().checked).toBe(false);
    fireEvent.click(all());
    expect(screen.getAllByRole("checkbox", { name: /^Select Subject/ }).every(c => (c as HTMLInputElement).checked)).toBe(true);
    expect(all().checked).toBe(true);
    expect(all().indeterminate).toBe(false);
    rerender(el(first, { onFinish: () => {} }));
    fireEvent.click(box("Subject m5"));
    expect(all().indeterminate).toBe(true);
    fireEvent.click(all()); // indeterminate header, unchecked -> select all again
    fireEvent.click(all());
    expect(screen.getAllByRole("checkbox", { name: /^Select Subject/ }).some(c => (c as HTMLInputElement).checked)).toBe(false);
  });

  it("a row's handlers see the current item, handler and rows, not the ones from its first render", () => {
    const onDecision1 = vi.fn();
    const onOpen1 = vi.fn();
    const withAction = (i: Item): Item => (i.id === "m4" || i.id === "m6" ? { ...i, status: "to_check", ownerBucketId: "b-client", myCall: { kind: "approve_send", label: "First label", summary: "s" } } : i);
    const s1 = stateOf(base.map(withAction));
    const { el, rerender } = mount();
    rerender(el(s1, { onDecision: onDecision1, onOpenItem: onOpen1 }));
    expect(within(screen.getByTestId("inbox-row-m4")).getByTestId("action-tag").textContent).toBe("First label");
    // Later: another label, a different handler, and one row fewer.
    const onDecision2 = vi.fn();
    const onOpen2 = vi.fn();
    const s2 = stateOf(base.filter(i => i.id !== "m9").map(i => (i.id === "m4" ? { ...withAction(i), myCall: { kind: "approve_send" as const, label: "Second label", summary: "s" } } : withAction(i))));
    rerender(el(s2, { onDecision: onDecision2, onOpenItem: onOpen2 }));
    const row = screen.getByTestId("inbox-row-m4");
    expect(within(row).getByTestId("action-tag").textContent).toBe("Second label");
    fireEvent.click(within(row).getByRole("button", { name: /Approve: Second label/ }));
    expect(onDecision2).toHaveBeenCalledWith("m4", "approve");
    expect(onDecision1).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByTestId("inbox-row-m6")).getByRole("button", { name: /^Skip/ }));
    expect(onDecision2).toHaveBeenCalledWith("m6", "ignore");
    fireEvent.click(within(row).getByText("Sender m4"));
    expect(onOpen1).not.toHaveBeenCalled();
    const call = onOpen2.mock.calls.at(-1)![0] as { itemId: string; queue: string[] };
    expect(call.itemId).toBe("m4");
    expect(call.queue).toHaveLength(ROWS - 1);
    expect(call.queue).not.toContain("m9");
  });
});
