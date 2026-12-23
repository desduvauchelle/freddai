import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CommanderState, Proposal } from "./api";
import type { Message, Project } from "../types";

const api = vi.hoisted(() => ({
  state: vi.fn(), todos: vi.fn(), todoSave: vi.fn(), notes: vi.fn(), proposals: vi.fn(), proposalRespond: vi.fn(), memory: vi.fn(),
}));
vi.mock("./api", () => ({ commanderApi: api }));
vi.mock("../Dormouse", () => ({ Dormouse: () => <div /> }));
vi.mock("../VoiceControls", () => ({ MicButton: () => null }));
vi.mock("../voice", () => ({ useVoice: () => ({ status: { ready: true }, phase: "idle" }) }));

import { CommanderView } from "./CommanderView";
import { CommanderTrailingContext } from "./TrailingContext";
import { ThreadTranscript } from "../../conversation/ThreadTranscript";
import { decisionNotesOf } from "../../conversation/decisionNotes";
import { placeDecisions } from "../../conversation/decisions";

const projects: Project[] = [{ id: "cmd", name: "Commander", path: "/c", color: "#888", policy: "inherit", account: null, last: null, kind: "commander" } as Project];
const state: CommanderState = { project: { id: "cmd", name: "Commander", path: "/c", objective: null, account: null, model: null }, thread_id: "t1", status: { needs_you: 1, running: 0, done_today: 0 } };
const at = (n: number) => new Date(n).toISOString();
const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  id: "p1", tool: "freddai_start_task", summary: 'save the schedule "Daily workflow suggestions"', project: null, arguments: { prompt: "Review" }, status: "pending",
  result: null, error: null, thread: null, created_at: new Date().toISOString(), decided_at: null, caller_thread: "t1", ...over,
});
const msg = (id: string, role: string, text: string, time: number) => ({ id, role, text, at: time, attachments: [] }) as unknown as Message;
const MESSAGES = [msg("m1", "user", "run it now", 1000), msg("m2", "assistant", "checking", 3000), msg("m3", "assistant", "newer reply", 9000)];

const view = () => render(<CommanderView projects={projects} renderConversation={() =>
  <ThreadTranscript messages={MESSAGES}><CommanderTrailingContext.Consumer>{t => t}</CommanderTrailingContext.Consumer></ThreadTranscript>}
  onSelectThread={vi.fn()} onOpenThread={vi.fn()} onNewThread={vi.fn(async () => {})} />);

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("freddai.commander.tools", JSON.stringify({ open: false, tab: "notes" }));
  api.state.mockResolvedValue(state); api.todos.mockResolvedValue([]); api.notes.mockResolvedValue([]); api.memory.mockResolvedValue([]);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("a pending approval is asked inline after the last message and is actionable", async () => {
  api.proposals.mockResolvedValue([proposal()]);
  view();
  const card = await screen.findByRole("article", { name: /Proposal:/ });
  expect(card.closest(".proposal-questions")).toBeTruthy();
  expect(screen.getByText("newer reply").compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(card).getByRole("button", { name: /Yes, start it/ })).toBeTruthy();
  expect(screen.queryByLabelText(/^Approved:/)).toBeNull();
});

it("once approved the question is gone and a compact confirmation sits in history at its time", async () => {
  api.proposals.mockResolvedValue([proposal()]);
  api.proposalRespond.mockResolvedValue(proposal({ status: "approved", result: "{}", decided_at: at(4000) }));
  view();
  fireEvent.click(await screen.findByRole("button", { name: /Yes, start it/ }));
  const note = await screen.findByLabelText('Approved: save the schedule "Daily workflow suggestions"');
  expect(screen.queryByRole("article", { name: /Proposal:/ })).toBeNull();
  // Chronological: after the message at 3000, before the newer one at 9000.
  const order = [...document.querySelectorAll(".thread-transcript > *")].map(e => e.getAttribute("aria-label") || e.textContent);
  const i = order.findIndex(l => l?.startsWith("Approved:"));
  expect(order[i - 1]).toBe("Assistant message");
  expect(order[i + 1]).toBe("Assistant message");
  expect(document.querySelectorAll(".thread-transcript > article")[1].textContent).toContain("checking");
  expect(note.compareDocumentPosition(screen.getByText("newer reply")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("after a reload from storage the decided proposal is a history note, not a question (approved and declined)", async () => {
  api.proposals.mockResolvedValue([
    proposal({ status: "approved", decided_at: at(4000) }),
    proposal({ id: "p2", summary: "send the email", status: "declined", decided_at: at(5000) }),
  ]);
  view();
  expect(await screen.findByLabelText('Approved: save the schedule "Daily workflow suggestions"')).toBeTruthy();
  expect(screen.getByLabelText("Declined: send the email")).toBeTruthy();
  expect(screen.queryByRole("article", { name: /Proposal:/ })).toBeNull();
});

it("a failed answer is loud: the question stays with an error, no confirmation is written", async () => {
  api.proposals.mockResolvedValue([proposal()]);
  api.proposalRespond.mockRejectedValue(new Error("host offline"));
  view();
  fireEvent.click(await screen.findByRole("button", { name: /Yes, start it/ }));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("host offline"));
  expect(screen.getByRole("article", { name: /Proposal:/ })).toBeTruthy();
  expect(screen.queryByLabelText(/^Approved:/)).toBeNull();
});

it("a proposal whose execution failed shows as a failed note with the reason", async () => {
  api.proposals.mockResolvedValue([proposal({ status: "failed", error: "Project folder is missing", decided_at: at(4000) })]);
  view();
  const note = await screen.findByRole("alert", { name: /^Failed:/ });
  expect(note.textContent).toContain("Project folder is missing");
});

it("decisionNotesOf keeps only this thread's dated answers; placeDecisions orders by time", () => {
  const notes = decisionNotesOf([proposal({ status: "approved", decided_at: at(4000) }), proposal({ id: "x", status: "approved", decided_at: at(4000), caller_thread: "other" }), proposal({ id: "y", status: "approved", decided_at: null }), proposal({ id: "z" })], "t1");
  expect(notes.map(n => n.id)).toEqual(["decision:p1"]);
  const items = MESSAGES.map(m => ({ kind: "message" as const, id: m.id, message: m }));
  const { before, end } = placeDecisions(items, [...notes, { ...notes[0], id: "late", at: 99000 }]);
  expect(before.get("m3")?.map(n => n.id)).toEqual(["decision:p1"]);
  expect(end.map(n => n.id)).toEqual(["late"]);
});

it("an approved send-message note shows the readable outcome, not the raw result", async () => {
  const result = '{"thread":"249f87f2-da4e-4ed4-b9d4-4051ff45efe6","link":"freddai://thread/249f87f2-da4e-4ed4-b9d4-4051ff45efe6","title":"READ-ONLY investigation. Change nothing: no edits, no...","project":"cd3cbf94-0902-419f-baf7-94a75d7f7b6f","delivered":"started","watching":true,"status":"starting","note":"The thread was not running, so interrupt behaved like queue."}';
  api.proposals.mockResolvedValue([proposal({ tool: "freddai_send_message", summary: 'send a message to the thread "READ-ONLY investigation" (interrupt mode)', status: "approved", result, decided_at: at(4000) })]);
  view();
  const note = await screen.findByLabelText(/^Approved: send a message/);
  expect(note.textContent).toContain("Message delivered to");
  expect(note.textContent).toContain("The thread was idle, so it was started.");
  expect(note.textContent).not.toContain('{"thread"');
  expect(note.querySelector(".decision-note-summary")?.getAttribute("title")).toContain("send a message to the thread");
});

it("a failed note without an error text still says the action failed", async () => {
  api.proposals.mockResolvedValue([proposal({ status: "failed", error: null, decided_at: at(4000) })]);
  view();
  const note = await screen.findByRole("alert", { name: /^Failed:/ });
  expect(note.textContent).toContain("The action failed.");
});
