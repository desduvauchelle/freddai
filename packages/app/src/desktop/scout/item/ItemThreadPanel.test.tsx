import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@freddai/shared/agent/client", () => ({ launchThread: vi.fn(), queueMessage: vi.fn(), respond: vi.fn(), stop: vi.fn() }));
vi.mock("@freddai/shared/agent/useFreddaiSnapshot", () => ({ useFreddaiSnapshot: () => ({ db: null, error: null, refresh: async () => {} }) }));
import { ItemThreadPanel, type ItemThreadPanelProps } from "./ItemThreadPanel";
import { bucket, codeItem, emailItem, eventItem, failedItem, NOW, source, testItems, workspace } from "./test-items";

afterEach(cleanup);
const itemsById = Object.fromEntries(Object.values(testItems).map(i => [i.id, i]));
function setup(over: Partial<ItemThreadPanelProps> = {}) {
  const cb = { onClose: vi.fn(), onNavigate: vi.fn(), onDecision: vi.fn(), onToggleFollowThrough: vi.fn(), onDraftChange: vi.fn(), onThreadStarted: vi.fn(), onAction: vi.fn() };
  const props: ItemThreadPanelProps = { item: emailItem, bucket, source, workspace, agentLabel: "Claude · Work", context: { itemId: emailItem.id }, itemsById, now: NOW, chat: { accounts: [{ id: "a", name: "Claude · Work", provider: "claude" }] }, ...cb, ...over };
  render(<ItemThreadPanel {...props} />);
  return cb;
}
const inflow = (itemId: string) => ({ itemId, queue: ["it-slack", "it-email", "it-todo"] });

describe("ItemThreadPanel", () => {
  it("email: full thread, context, step log, bucket and draft", () => {
    setup();
    const left = screen.getByRole("region", { name: "Original" });
    expect(within(left).getByText(/would like to pilot LiveCase/)).toBeTruthy();
    expect(within(left).getByText(/How many staff|Could you tell me how many staff/)).toBeTruthy();
    expect(within(left).getByText(/About 14 staff/)).toBeTruthy();
    expect(within(left).getByText("staff-list.xlsx")).toBeTruthy();
    expect(within(left).getByText(/Steven Hyde is a Lead/)).toBeTruthy();
    expect(within(left).getByText(/Read: Gmail · LiveCase, Lucy, Price sheet/)).toBeTruthy();
    expect(within(left).getByText("Sales inquiry")).toBeTruthy();
    expect(within(left).getByText(/a quote is over \$1,000/)).toBeTruthy();
    const log = within(left).getByRole("list", { name: "Step log" });
    expect(within(log).getAllByRole("listitem")).toHaveLength(6);
    expect(within(log).getByText(/send, log in Lucy/)).toBeTruthy();
    expect(within(left).getByText(/Confidence 88%/)).toBeTruthy();
    expect(within(left).getByText("Waits for your OK", { selector: ".sit-status" })).toBeTruthy();
    expect((within(left).getByLabelText("Draft body") as HTMLTextAreaElement).value).toContain("$1,260");
    expect(screen.queryByRole("group", { name: "Decision" })).toBeNull();
  });

  it("bucket name in details and in What Freddai did opens the bucket", () => {
    const onOpenBucket = vi.fn();
    setup({ onOpenBucket });
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const details = screen.getByRole("region", { name: "Item details" });
    fireEvent.click(within(details).getByRole("button", { name: bucket.name }));
    expect(onOpenBucket).toHaveBeenLastCalledWith(bucket.id);
    const did = screen.getByLabelText("Bucket");
    fireEvent.click(within(did).getByRole("button", { name: bucket.name }));
    expect(onOpenBucket).toHaveBeenCalledTimes(2);
  });

  it("edited draft is reported on blur", () => {
    const { onDraftChange } = setup();
    const ta = screen.getByLabelText("Draft body");
    fireEvent.change(ta, { target: { value: "New body" } });
    fireEvent.blur(ta);
    expect(onDraftChange).toHaveBeenCalledWith("it-email", "New body");
  });

  it("inflow mode: k of N, Previous/Next navigate and decision buttons call back", () => {
    const cb = setup({ context: inflow("it-email") });
    expect(screen.getByTestId("queue-position").textContent).toBe("2 of 3");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(cb.onNavigate).toHaveBeenCalledWith("it-todo");
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(cb.onNavigate).toHaveBeenCalledWith("it-slack");
    const bar = screen.getByRole("group", { name: "Decision" });
    fireEvent.click(within(bar).getByRole("button", { name: "Approve & send" }));
    for (const [name, action] of [["Edit draft", "edit"], ["Ignore", "ignore"], ["Not now", "not_now"], ["Suggest automation", "suggest_automation"]] as const) {
      fireEvent.click(within(bar).getByRole("button", { name }));
      expect(cb.onDecision).toHaveBeenLastCalledWith("it-email", action);
    }
    expect(cb.onDecision).toHaveBeenCalledWith("it-email", "approve");
    expect(within(bar).getByText(/stays in Needs review until Steven Hyde replies/)).toBeTruthy();
    expect(within(bar).getByText(/Approving also teaches the bucket/)).toBeTruthy();
    fireEvent.click(within(bar).getByRole("checkbox", { name: "Needs follow-through" }));
    expect(cb.onToggleFollowThrough).toHaveBeenCalledWith("it-email", false);
  });

  it("disables Previous at the start and Next at the end", () => {
    setup({ context: inflow("it-slack"), item: testItems.slack });
    expect((screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    setup({ context: inflow("it-todo"), item: testItems.todo });
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("queue-position").textContent).toBe("3 of 3");
  });

  it("closes on Escape and on backdrop click", () => {
    const cb = setup();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(cb.onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("item-thread-backdrop"));
    expect(cb.onClose).toHaveBeenCalledTimes(2);
  });

  it("details panel has a follow-through checkbox", () => {
    const cb = setup();
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const region = screen.getByRole("region", { name: "Item details" });
    expect(within(region).getByText("Sales inquiry")).toBeTruthy();
    expect(within(region).getByText("LiveCase")).toBeTruthy();
    fireEvent.click(within(region).getByRole("checkbox"));
    expect(cb.onToggleFollowThrough).toHaveBeenCalledWith("it-email", false);
  });

  it("a running item shows Working and the panel has no project pin", () => {
    setup({ item: { ...emailItem, run: { ...emailItem.run!, status: "running" } } });
    expect(screen.getByText("Working")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pin" })).toBeNull();
  });

  it("event: attendees with RSVP and Join action", () => {
    const cb = setup({ item: eventItem, bucket: undefined, context: { itemId: eventItem.id } });
    const left = screen.getByRole("region", { name: "Original" });
    expect(within(left).getByText("Steven Hyde")).toBeTruthy();
    expect(within(left).getByText("maybe")).toBeTruthy();
    expect(within(left).getByText("Walk through the classroom pilot setup and agree on a start date.")).toBeTruthy();
    fireEvent.click(within(left).getByRole("button", { name: "Join" }));
    expect(cb.onAction).toHaveBeenCalledWith("it-event", "join");
  });

  it("code: PR essentials and Review PR action", () => {
    const cb = setup({ item: codeItem, bucket: undefined, context: { itemId: codeItem.id } });
    expect(screen.getByText("#318 · checks passing")).toBeTruthy();
    expect(screen.getByText("Pacific-time accounts see UTC timestamps in the CSV.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Review PR" }));
    expect(cb.onAction).toHaveBeenCalledWith("it-code", "review_pr");
  });

  it("Add to bucket: button next to Archive, \"b\" opens the menu unless typing", () => {
    setup({ buckets: [bucket], onAddToBucket: vi.fn(async () => undefined), onNewBucketFromItem: vi.fn() });
    expect(screen.getByRole("button", { name: "Archive" })).toBeTruthy();
    const input = screen.getAllByRole("textbox")[0]!;
    fireEvent.keyDown(input, { key: "b" });
    expect(screen.queryByRole("menu", { name: "Add to bucket" })).toBeNull();
    fireEvent.keyDown(document.body, { key: "b" });
    expect(screen.getByRole("menu", { name: "Add to bucket" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /Sales inquiry/ })).toBeTruthy();
  });
});

describe("ItemThreadPanel: needs-you banner", () => {
  it("explains a failed item and Mark done / Dismiss go through onAction", () => {
    const cb = setup({ item: failedItem, bucket: undefined, context: { itemId: failedItem.id } });
    const banner = screen.getByTestId("item-attention");
    expect(within(banner).getByText("Needs you")).toBeTruthy();
    expect(within(banner).getByText("The automation could not finish")).toBeTruthy();
    expect(within(banner).getByTestId("item-attention-detail").textContent).toContain("Claude Code froze: no output for 1200 minutes");
    expect(within(banner).getByText("Do it yourself, then mark it done, or dismiss it.")).toBeTruthy();
    expect(within(banner).queryByRole("button", { name: "Run again" })).toBeNull();
    fireEvent.click(within(banner).getByRole("button", { name: "Mark done" }));
    expect(cb.onAction).toHaveBeenLastCalledWith(failedItem.id, "mark_done");
    fireEvent.click(within(banner).getByRole("button", { name: "Dismiss" }));
    expect(cb.onAction).toHaveBeenLastCalledWith(failedItem.id, "dismiss");
  });
  it("collapses a long reason behind Show more", () => {
    setup({ item: { ...failedItem, timeline: [{ at: 1, label: "X could not finish", detail: "Boom. " + "very long diagnostic text ".repeat(20) }] }, bucket: undefined, context: { itemId: failedItem.id } });
    const detail = screen.getByTestId("item-attention-detail");
    expect(detail.className).toContain("sit-attn-clamp");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(detail.className).not.toContain("sit-attn-clamp");
  });
  it("is absent when the item does not need the user", () => {
    setup({ item: { ...failedItem, status: "done" }, bucket: undefined, context: { itemId: failedItem.id } });
    expect(screen.queryByTestId("item-attention")).toBeNull();
  });
  it("is absent in queue mode, where the Decision block already explains it", () => {
    setup({ context: inflow(emailItem.id) });
    expect(screen.getByRole("group", { name: "Decision" })).toBeTruthy();
    expect(screen.queryByTestId("item-attention")).toBeNull();
  });
});
