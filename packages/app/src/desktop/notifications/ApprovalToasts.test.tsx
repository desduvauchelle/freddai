import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Session } from "../types";
import { ApprovalToasts, approvalRequests } from "./ApprovalToasts";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const command = (id: string, title: string, asked?: number, extra: Partial<Session> = {}): Session => ({
  id, project: "p", account: "a", title, status: "waiting", updated: 1, provider_id: null, messages: [], error: null,
  pending: { id: 1, request_id: `r-${id}`, method: "item/commandExecution/requestApproval", params: { command: "rm -rf build", reason: "Clean" }, freddai: asked ? { asked_at: asked } : undefined },
  ...extra,
});
const question = (id: string): Session => ({ ...command(id, `Q ${id}`), pending: { id: 2, method: "item/tool/requestUserInput", params: { questions: [{ question: "Which branch?", options: [] }] } } });
const fns = () => ({ onReply: vi.fn(async () => {}), onDetails: vi.fn(), onOpenThread: vi.fn(), onShowAll: vi.fn() });
const asMessages = (...texts: string[]) => texts.map((text, i) => ({ id: `m${i}`, role: "assistant", text }));
const requests = (sessions: Session[]) => approvalRequests(sessions, () => "codex");

it("derives stable ids and orders oldest first", () => {
  const list = requests([command("b", "B", 20), command("a", "A", 10), { ...command("c", "C"), pending: null }]);
  expect(list.map(r => r.id)).toEqual(["a:r-a", "b:r-b"]);
});

it("renders one toast per pending session in a labelled region", () => {
  render(<ApprovalToasts requests={requests([command("a", "Alpha", 1), command("b", "Beta", 2)])} {...fns()} />);
  const region = screen.getByRole("region", { name: "Requests waiting for an answer" });
  expect(within(region).getAllByTestId("approval-toast")).toHaveLength(2);
  expect(screen.getByRole("group", { name: "Approval needed: Alpha" })).toBeTruthy();
  expect(screen.getAllByText("rm -rf build", { exact: false }).length).toBeGreaterThan(0);
});

it("Allow and Decline reply with the right flag; Details opens the modal; title opens the thread", async () => {
  const f = fns();
  const s = command("a", "Alpha", 1);
  render(<ApprovalToasts requests={requests([s])} {...f} />);
  await userEvent.click(screen.getByRole("button", { name: "Allow once" }));
  expect(f.onReply).toHaveBeenLastCalledWith(s, true);
  await userEvent.click(screen.getByRole("button", { name: "Decline" }));
  expect(f.onReply).toHaveBeenLastCalledWith(s, false);
  await userEvent.click(screen.getByRole("button", { name: "Details" }));
  expect(f.onDetails).toHaveBeenCalledWith("a");
  await userEvent.click(screen.getByRole("button", { name: "Alpha" }));
  expect(f.onOpenThread).toHaveBeenCalledWith("a");
});

it("has an Open thread icon button that opens the request's thread", async () => {
  const f = fns();
  render(<ApprovalToasts requests={requests([command("a", "Alpha", 1)])} {...f} />);
  const open = screen.getByRole("button", { name: "Open thread" });
  expect(open.textContent).toBe("");
  await userEvent.click(open);
  expect(f.onOpenThread).toHaveBeenCalledWith("a");
});

it("a question only offers Answer…", async () => {
  const f = fns();
  render(<ApprovalToasts requests={requests([question("q")])} {...f} />);
  expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
  expect(screen.getByText("Your input is needed")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Answer…" }));
  expect(f.onDetails).toHaveBeenCalledWith("q");
});

it("shows at most three and a +N more row that goes to Home", async () => {
  const f = fns();
  render(<ApprovalToasts requests={requests([1, 2, 3, 4, 5].map(n => command(`s${n}`, `T${n}`, n)))} {...f} />);
  expect(screen.getAllByTestId("approval-toast")).toHaveLength(3);
  await userEvent.click(screen.getByRole("button", { name: "See all waiting threads" }));
  expect(f.onShowAll).toHaveBeenCalled();
});

it("a failed reply keeps the toast, shows the error and logs it", async () => {
  const f = fns();
  f.onReply.mockRejectedValueOnce(new Error("host unreachable"));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  render(<ApprovalToasts requests={requests([command("a", "Alpha", 1)])} {...f} />);
  await userEvent.click(screen.getByRole("button", { name: "Allow once" }));
  expect((await screen.findByRole("alert")).textContent).toBe("host unreachable");
  expect(screen.getAllByTestId("approval-toast")).toHaveLength(1);
  expect((screen.getByRole("button", { name: "Allow once" }) as HTMLButtonElement).disabled).toBe(false);
  expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({ event: "approval_toast.respond_failed", sessionId: "a", requestId: "r-a", error: "host unreachable" });
});

it("disables the buttons and guards double submit while sending", async () => {
  const f = fns();
  let done!: () => void;
  f.onReply.mockImplementationOnce(() => new Promise<void>(r => { done = r; }));
  render(<ApprovalToasts requests={requests([command("a", "Alpha", 1)])} {...f} />);
  await userEvent.click(screen.getByRole("button", { name: "Allow once" }));
  expect((screen.getByRole("button", { name: "Allow once" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "Decline" }) as HTMLButtonElement).disabled).toBe(true);
  expect(f.onReply).toHaveBeenCalledTimes(1);
  done();
  await waitFor(() => expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy());
});

it("disappears when the pending clears, and hides for Home or its own details modal", async () => {
  const f = fns();
  const s = command("a", "Alpha", 1);
  const view = render(<ApprovalToasts requests={requests([s])} {...f} />);
  view.rerender(<ApprovalToasts requests={requests([s])} {...f} hidden />);
  expect(screen.queryByTestId("approval-toast")).toBeNull();
  view.rerender(<ApprovalToasts requests={requests([s])} {...f} detailsSessionId="a" />);
  await waitFor(() => expect(screen.queryByTestId("approval-toast")).toBeNull());
  view.rerender(<ApprovalToasts requests={requests([s])} {...f} />);
  expect(screen.getAllByTestId("approval-toast")).toHaveLength(1);
  view.rerender(<ApprovalToasts requests={requests([{ ...s, pending: null }])} {...f} />);
  await waitFor(() => expect(screen.queryByTestId("approval-toast")).toBeNull());
});

it("shows project, doing-now and why rows from the thread and request", () => {
  const s = command("a", "Alpha", 1, { messages: asMessages("Fixing the build. Clearing the cache next.") });
  s.pending = { ...s.pending!, params: { command: "rm -rf build" } };
  render(<ApprovalToasts requests={requests([s])} {...fns()} projectName={() => "Freddai"} />);
  expect(screen.getByTestId("approval-project").textContent).toBe("Freddai");
  expect(screen.getByTestId("approval-doing-now").textContent).toBe("Fixing the build.");
  expect(screen.getByTestId("approval-why").textContent).toBe("Clearing the cache next.");
});

it("omits the why row when the thread has no earlier text and the request states no reason", () => {
  const s = command("a", "Alpha", 1);
  s.pending = { ...s.pending!, params: { command: "ls" } };
  render(<ApprovalToasts requests={requests([s])} {...fns()} />);
  expect(screen.queryByTestId("approval-why")).toBeNull();
  expect(screen.queryByTestId("approval-doing-now")).toBeNull();
});

it("collapses a long command with a Show more toggle", async () => {
  const s = command("a", "Alpha", 1);
  s.pending = { ...s.pending!, params: { command: Array.from({ length: 8 }, (_, i) => `echo ${i}`).join("\n") } };
  render(<ApprovalToasts requests={requests([s])} {...fns()} />);
  const toggle = screen.getByRole("button", { name: "Show more" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  await userEvent.click(toggle);
  expect(screen.getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");
});

it("puts every action on one row in visual order, with Details as an icon", () => {
  const { container } = render(<ApprovalToasts requests={requests([command("a", "Alpha", 1)])} {...fns()} />);
  const names = [...container.querySelectorAll(".approval-toast-actions button")].map(b => b.getAttribute("aria-label") ?? b.textContent);
  expect(names).toEqual(["Allow once", "Decline", "Open thread", "Details"]);
});
