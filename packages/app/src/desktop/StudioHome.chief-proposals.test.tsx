import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HomeView } from "./HomeView";
import { resolveHomeLaunch } from "./home-launch";
import { resetDrafts } from "./drafts";
import type { Account, Message, Project } from "./types";
import type { Proposal } from "./commander/api";
import { ThreadTranscript } from "../conversation/ThreadTranscript";
import { CommanderTrailingContext } from "./commander/TrailingContext";

const h = vi.hoisted(() => ({ proposals: [] as unknown[], respond: vi.fn() }));
vi.mock("./commander/useCommander", () => ({ useCommander: () => ({ state: { thread_id: "chief-1", project: { name: "Master Chief" } }, loaded: true, proposals: h.proposals, todos: [], activity: [], error: "", refresh: async () => {}, exists: true }) }));
vi.mock("./commander/api", () => ({ commanderApi: { proposalRespond: h.respond, proposals: vi.fn(async () => []), todos: vi.fn(async () => []) } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({ date: "", summary: null, running: false, error: null, threads: 0 })) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
vi.mock("./VoiceControls", () => ({ MicButton: () => null, VoiceNotice: () => null }));
HTMLElement.prototype.scrollIntoView ??= () => {};
beforeEach(() => { h.proposals = []; h.respond.mockReset(); });
afterEach(() => { cleanup(); resetDrafts(); localStorage.clear(); });

const account: Account = { id: "a", name: "Main", provider: "claude", color: "#fff" };
const project: Project = { id: "alpha", name: "Alpha", path: "/p/alpha", color: "#888", policy: "inherit", account: null, last: null };
const RESULT = '{"thread":"249f87f2-da4e-4ed4-b9d4-4051ff45efe6","link":"freddai://thread/249f87f2-da4e-4ed4-b9d4-4051ff45efe6","title":"READ-ONLY investigation. Change nothing: no edits, no...","project":"cd3cbf94-0902-419f-baf7-94a75d7f7b6f","delivered":"started","watching":true,"status":"starting","note":"The thread was not running, so interrupt behaved like queue."}';
const at = (n: number) => new Date(n).toISOString();
const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  id: "p1", tool: "freddai_send_message", summary: 'send a message to the thread "READ-ONLY investigation" (interrupt mode)', project: null, arguments: {}, status: "pending",
  result: null, error: null, thread: null, created_at: new Date().toISOString(), decided_at: null, caller_thread: "chief-1", ...over,
});
const msg = (id: string, role: string, text: string, time: number) => ({ id, role, text, at: time, attachments: [] }) as unknown as Message;
const MESSAGES = [msg("m1", "user", "go", 1000), msg("m3", "assistant", "newer reply", 9000)];
const home = () => render(<HomeView {...({
  sessions: [], projects: [project], accounts: [account], now: Date.now(), canCreate: true, native: true,
  onNewThread: vi.fn(), onOpenThread: vi.fn(), onTogglePin: vi.fn(), resolveLaunch: vi.fn((id: string) => resolveHomeLaunch({ accounts: [account], projects: [project], sessions: [], preferences: { last_selected: "a" } } as never, id, "bypass")), onAddProject: vi.fn(), onCreateThread: vi.fn(),
  commander: { onOpen: vi.fn(), onSend: vi.fn(async () => {}) }, onWatchThreads: vi.fn(),
  renderThread: () => <ThreadTranscript messages={MESSAGES}><CommanderTrailingContext.Consumer>{t => t}</CommanderTrailingContext.Consumer></ThreadTranscript>,
} as unknown as ComponentProps<typeof HomeView>)} />);

it("the Home chief chat shows an answered send-message proposal as a readable note", async () => {
  h.proposals = [proposal({ status: "approved", result: RESULT, decided_at: at(4000) })];
  home();
  const note = await screen.findByLabelText(/^Approved: send a message/);
  expect(note.textContent).toContain("Message delivered to");
  expect(note.textContent).not.toContain('{"thread"');
});

it("the Home chief chat asks a pending proposal inline, and answering Yes swaps the card for the note", async () => {
  h.proposals = [proposal()];
  h.respond.mockResolvedValue(proposal({ status: "approved", result: RESULT, decided_at: at(4000) }));
  home();
  const card = await screen.findByRole("article", { name: /Proposal:/ });
  expect(card.closest(".proposal-questions")).toBeTruthy();
  fireEvent.click(within(card).getByRole("button", { name: /^Yes/ }));
  const note = await screen.findByLabelText(/^Approved: send a message/);
  expect(note.textContent).toContain("Message delivered to");
  expect(screen.queryByRole("article", { name: /Proposal:/ })).toBeNull();
});
