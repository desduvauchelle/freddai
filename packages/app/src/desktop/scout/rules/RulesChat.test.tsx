import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ launchThread: vi.fn(), queueMessage: vi.fn(), respond: vi.fn(), stop: vi.fn(), db: null as unknown }));
vi.mock("@freddai/shared/agent/client", () => ({ launchThread: mocks.launchThread, queueMessage: mocks.queueMessage, respond: mocks.respond, stop: mocks.stop }));
vi.mock("@freddai/shared/agent/useFreddaiSnapshot", () => ({ useFreddaiSnapshot: () => ({ db: mocks.db, error: null, refresh: async () => {} }) }));
vi.mock("../../../conversation/ThreadTranscript", () => ({ ThreadTranscript: ({ messages, children }: { messages: { id: string; text: string }[]; children?: unknown }) => <div>{messages.map(m => <p key={m.id}>{m.text}</p>)}{children as never}</div> }));
import { RulesChat } from "./RulesChat";
import { bucket, source } from "../item/test-items";

const reply = (json: string) => "Here is a change.\n```json\n" + json + "\n```";
const slack = { ...source, id: "src-slack", kind: "slack" as const, label: "Slack #vendors" };
const setReply = (text: string) => { mocks.db = { accounts: [{ id: "a1", name: "Claude", provider: "claude" }], projects: [{ id: "p1", name: "Freddai" }], sessions: [{ id: "t1", status: "idle", account: "a1", messages: [{ id: "m1", role: "assistant", text }], pending: null }] }; };

async function start(onApply = vi.fn()) {
  render(<RulesChat bucket={bucket} sources={[source, slack]} onApply={onApply} />);
  fireEvent.change(screen.getByLabelText("Message Scout about this bucket"), { target: { value: "turn off sending and add vendors" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(mocks.launchThread).toHaveBeenCalled());
  return onApply;
}
beforeEach(() => { mocks.launchThread.mockReset().mockResolvedValue("t1"); mocks.queueMessage.mockReset(); mocks.db = { accounts: [{ id: "a1", name: "Claude", provider: "claude" }], projects: [{ id: "p1", name: "Freddai" }], sessions: [] }; });
afterEach(cleanup);

describe("RulesChat", () => {
  it("sends the bucket JSON and allowed step kinds as context", async () => {
    await start();
    const prompt = (mocks.launchThread.mock.calls[0]![0] as { prompt: string }).prompt;
    expect(prompt).toContain('"id": "b-sales"');
    expect(prompt).toContain("Allowed step kinds: read_thread");
    expect(prompt).toContain("turn off sending and add vendors");
  });

  it("renders a proposal card in plain words and Apply calls onApply with the merged bucket", async () => {
    const onApply = await start();
    const steps = bucket.steps.map(s => (s.id === "s4" ? { ...s, enabled: false } : s));
    setReply(reply(JSON.stringify({ bucketPatch: { steps, sourceIds: ["src-gmail-lc"] } })));
    fireEvent.change(screen.getByLabelText("Message Scout about this bucket"), { target: { value: "ok" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Turn off: Send after your OK")).toBeTruthy();
    expect(screen.queryByText(/inbox/i)).toBeNull(); // the same one inbox: nothing to say about it
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    const next = onApply.mock.calls[0]![0];
    expect(next.sourceIds).toEqual(["src-gmail-lc"]);
    expect(next.steps[3].enabled).toBe(false);
    expect(next.name).toBe(bucket.name);
    expect(screen.getByText("Applied")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("shows a visible error naming an unknown step kind and a two-inbox sourceIds (a bucket belongs to exactly one inbox)", async () => {
    const onApply = await start();
    setReply(reply(JSON.stringify({ bucketPatch: { steps: [{ id: "x", kind: "teleport", label: "Beam" }], sourceIds: ["src-gmail-lc", "src-slack"] } })));
    fireEvent.change(screen.getByLabelText("Message Scout about this bucket"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain('unknown step kind "teleport"');
    expect(alert.textContent).toContain("a bucket belongs to exactly one inbox (got 2)");
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    expect(onApply).not.toHaveBeenCalled();
  });

  it("reports malformed JSON instead of dropping it", async () => {
    await start();
    setReply(reply('{"bucketPatch": {"name": }}'));
    fireEvent.change(screen.getByLabelText("Message Scout about this bucket"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toContain("not valid JSON");
  });
});
