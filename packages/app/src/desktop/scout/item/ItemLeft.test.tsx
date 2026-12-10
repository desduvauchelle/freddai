import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async () => ({ thread_id: "t", subject: "S", messages: [] })));
vi.mock("@tauri-apps/api/core", () => ({ invoke, isTauri: () => true }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn() }));
import { ItemLeft } from "./ItemLeft";
import { bucket, emailItem, NOW, source } from "./test-items";

afterEach(() => { cleanup(); invoke.mockClear(); });
const props = { item: { ...emailItem, externalId: "m9", externalThreadId: "t9" }, now: NOW, onDraftChange: vi.fn() };

describe("ItemLeft email thread", () => {
  it("renders the live MailThread only for service sources", async () => {
    render(<ItemLeft {...props} source={{ ...source, serviceId: "composio-gmail" }} />);
    await screen.findByLabelText("Email thread");
    expect(invoke).toHaveBeenCalledWith("scout_mail_thread", { params: { account: source.account, thread_id: "t9", message_id: "m9" } });
    expect(screen.queryByText(/Full thread is available/)).toBeNull();
    expect(screen.queryByText(/Thread ·/)).toBeNull();
  });

  it("keeps the summary view and a muted note for other sources", () => {
    render(<ItemLeft {...props} source={source} />);
    expect(screen.getByText(/Thread · /)).toBeTruthy();
    expect(screen.getByText("Full thread is available for mailboxes connected through a service.")).toBeTruthy();
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("ItemLeft classifier probabilities", () => {
  const cls = { model: "m", at: 1, bucketsRev: 1, choice: null, confidence: 0.4, refused: false };
  const unowned = (classifier: object) => ({ ...props.item, ownerBucketId: undefined, reasoning: undefined, classifier: { ...cls, ...classifier } }) as typeof props.item;
  const top = [{ bucketId: "a", name: "Invoices", p: 0.42 }, { bucketId: "b", name: "Support", p: 0.3 }, { bucketId: "c", name: "Sales", p: 0.12 }, { bucketId: "d", name: "Misc", p: 0.1 }, { bucketId: null, name: "Other", p: 0.06 }];

  it("lists the closest buckets with a low-confidence line", () => {
    render(<ItemLeft {...props} item={unowned({ top })} source={source} />);
    const block = screen.getByLabelText("Closest buckets");
    expect(block.textContent).toContain("Invoices 42%");
    expect(block.textContent).toContain("Support 30%");
    expect(block.textContent).toContain("Sales 12%");
    expect(block.textContent).not.toContain("Misc");
    expect(block.textContent).toContain("Not confident enough to sort it");
    expect(block.textContent).not.toContain("Judged from the preview only");
  });

  it("says no bucket fits when the model chose Other, and skips entries under 1%", () => {
    render(<ItemLeft {...props} item={unowned({ top: [{ bucketId: null, name: "Other", p: 0.7 }, { bucketId: "a", name: "Invoices", p: 0.2 }, { bucketId: "b", name: "Tiny", p: 0.004 }] })} source={source} />);
    const block = screen.getByLabelText("Closest buckets");
    expect(block.textContent).toContain("No bucket fits");
    expect(block.textContent).toContain("Invoices 20%");
    expect(block.textContent).not.toContain("Tiny");
    expect(block.textContent).not.toContain("Not confident");
  });

  it("does not hint a bucket the user removed this email from", () => {
    const removed = { ...bucket, id: "a", name: "Invoices", examples: { positive: [], negative: [props.item.id] } };
    const kept = { ...bucket, id: "b", name: "Support", examples: { positive: [], negative: ["someone-else"] } };
    render(<ItemLeft {...props} item={unowned({ top })} source={source} buckets={[removed, kept]} />);
    const block = screen.getByLabelText("Closest buckets");
    expect(block.textContent).not.toContain("Invoices");
    expect(block.textContent).toContain("Support 30%");
    expect(block.textContent).toContain("Sales 12%");
  });

  it("shows the preview-only line for snippet basis, owned or not", () => {
    const { unmount } = render(<ItemLeft {...props} item={unowned({ top, basis: "snippet" })} source={source} />);
    expect(screen.getByText("Judged from the preview only; the full email could not be loaded")).toBeTruthy();
    unmount();
    render(<ItemLeft {...props} item={{ ...props.item, classifier: { ...cls, basis: "snippet" } }} source={source} />);
    expect(screen.getByText("Judged from the preview only; the full email could not be loaded")).toBeTruthy();
    expect(screen.queryByLabelText("Closest buckets")).toBeNull();
  });

  it("renders nothing extra without classifier.top", () => {
    render(<ItemLeft {...props} item={unowned({})} source={source} />);
    expect(screen.queryByLabelText("Closest buckets")).toBeNull();
    expect(screen.queryByText(/Judged from the preview/)).toBeNull();
  });
});
