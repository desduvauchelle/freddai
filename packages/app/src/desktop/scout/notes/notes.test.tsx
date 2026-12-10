import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestState, TEST_NOW } from "../overview/test-state";
import type { Note } from "../types";

const store = vi.hoisted(() => ({ loadScoutState: vi.fn(), saveItems: vi.fn(async (_f: unknown) => {}), saveBuckets: vi.fn(async (_f: unknown) => {}), saveChecks: vi.fn(async (_f: unknown) => {}), saveSourcePrefs: vi.fn(async (_f: unknown) => {}) }));
vi.mock("../store", () => store);
const tauri = vi.hoisted(() => ({ on: false, invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => undefined) }));
vi.mock("@tauri-apps/api/core", async importOriginal => ({ ...(await importOriginal<typeof import("@tauri-apps/api/core")>()), isTauri: () => tauri.on, invoke: tauri.invoke }));
vi.mock("../../scout-inbox/SourcesPane", () => ({ SourcesPane: () => null }));
const agent = vi.hoisted(() => ({ launchThread: vi.fn(), queueMessage: vi.fn(), respond: vi.fn(), stop: vi.fn() }));
vi.mock("@freddai/shared/agent/client", async importOriginal => ({ ...(await importOriginal<typeof import("@freddai/shared/agent/client")>()), ...agent }));
vi.mock("@freddai/shared/agent/useFreddaiSnapshot", () => ({ useFreddaiSnapshot: () => ({ db: null, error: null, refresh: async () => {} }) }));
import { Overview } from "../overview/Overview";
import { ScoutApp } from "../ScoutApp";
import { NoteThreadPanel } from "./NoteThreadPanel";
import { buildNotePrompt } from "./NoteChat";
import { NoteMarkdown } from "./markdown";
import { configureAgentTransport } from "@freddai/shared/agent/transport";
import { isNoteUnread, useScoutNotes, type NotesApi } from "./notes-api";
import { isTransientHostError, withHostRetry } from "../host-retry";

afterEach(() => { cleanup(); tauri.on = false; tauri.invoke.mockReset(); store.loadScoutState.mockReset(); Object.values(agent).forEach(f => f.mockReset()); });
beforeEach(() => { vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })); });

const note = (over: Partial<Note> = {}): Note => ({ id: "note-b1-st2", title: "School digests", bucketId: "b1", stepId: "st2", workspaceId: "lc", markdown: "## Burbank campus\n- 2026-11-19 · **Picture day** Fri (see [site](https://example.com))\n", updatedAt: TEST_NOW - 2 * 3_600_000, ...over });
const raw = (n: Note, history: { at: number; markdown: string; proposalId?: string }[] = []) => ({ id: n.id, title: n.title, bucketId: n.bucketId, stepId: n.stepId, workspaceId: n.workspaceId, markdown: n.markdown, updatedAt: n.updatedAt, updatedBy: n.updatedBy, history });
const overview = (notes?: Note[], onOpenNote = vi.fn()) => {
  render(<Overview state={makeTestState()} now={TEST_NOW} onOpenItem={vi.fn()} onOpenInflow={vi.fn()} onSeeWrapUp={vi.fn()} notes={notes} onOpenNote={onOpenNote} />);
  return onOpenNote;
};
const tile = (workspaceId: string) => screen.getByTestId(`notes-${workspaceId}`);

describe("Overview notepads in workspace Notes tiles", () => {
  const READ = { readAt: TEST_NOW + 10_000_000 };
  it("has no standalone Notepads section and no header note button", () => {
    overview([note()]);
    expect(screen.queryByTestId("notepads")).toBeNull();
    expect(screen.queryByTestId("notepad-chip")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Notes for/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "Notepads" })).toBeNull();
  });
  it("renders a note with a workspaceId as a tile-note row inside that workspace's Notes tile", () => {
    const open = overview([note()]);
    const rows = within(tile("lc")).getAllByTestId("tile-note");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tagName).toBe("BUTTON");
    expect(rows[0]!.textContent).toContain("School digests");
    expect(rows[0]!.textContent).toMatch(/updated .*ago|updated just now/);
    expect(screen.queryByTestId("notes-rs")).toBeNull();
    fireEvent.click(rows[0]!);
    expect(open).toHaveBeenCalledWith("note-b1-st2");
  });
  it("a workspace with a note but no inbox shows the Notes tile, not the empty state", () => {
    const state = makeTestState();
    state.items = { ...state.items, workspaces: [...state.items.workspaces, { id: "fresh", name: "Fresh", color: "#123456", order: 9, collapsed: false }] };
    const show = (notes?: Note[]) => render(<Overview state={state} now={TEST_NOW} onOpenItem={vi.fn()} onOpenInflow={vi.fn()} onSeeWrapUp={vi.fn()} notes={notes} onOpenNote={vi.fn()} />);
    show();
    expect(screen.getByTestId("workspace-empty")).toBeTruthy();
    cleanup();
    show([note({ workspaceId: "fresh" })]);
    expect(within(tile("fresh")).getByTestId("tile-note")).toBeTruthy();
    expect(screen.queryByTestId("workspace-empty")).toBeNull();
  });
  it("shows an unread dot and sorts unread first, then newest", () => {
    overview([note({ id: "old-read", title: "Old read", updatedAt: TEST_NOW - 1000, ...READ }), note({ id: "new-read", title: "New read", updatedAt: TEST_NOW - 10, ...READ }), note({ id: "unread", title: "Fresh", updatedAt: TEST_NOW - 5000 })]);
    const rows = within(tile("lc")).getAllByTestId("tile-note");
    expect(rows.map(r => r.getAttribute("data-unread"))).toEqual(["true", "false", "false"]);
    expect(rows.map(r => r.textContent)).toEqual([expect.stringContaining("Fresh"), expect.stringContaining("New read"), expect.stringContaining("Old read")]);
    expect(within(rows[0]!).getByTestId("note-unread-dot")).toBeTruthy();
    expect(within(rows[1]!).queryByTestId("note-unread-dot")).toBeNull();
  });
  it("shows five notes and expands the rest behind 'N more notes'", () => {
    overview([1, 2, 3, 4, 5, 6, 7].map(n => note({ id: `n${n}`, title: `Note ${n}`, updatedAt: TEST_NOW - n * 1000, ...READ })));
    expect(within(tile("lc")).getAllByTestId("tile-note")).toHaveLength(5);
    fireEvent.click(within(tile("lc")).getByRole("button", { name: "2 more notes" }));
    expect(within(tile("lc")).getAllByTestId("tile-note")).toHaveLength(7);
  });
  it("renders orphan notes (no workspace, unknown workspace) in the No workspace tile, after the workspaces", () => {
    overview([note({ id: "a", title: "No ws", workspaceId: undefined, bucketId: "b2" }), note({ id: "b", title: "Gone ws", workspaceId: "deleted", bucketId: "b2" })]);
    const t = screen.getByTestId("tile-unassigned-notes");
    expect(within(t).getByRole("heading", { name: "No workspace" })).toBeTruthy();
    expect(within(t).getAllByTestId("tile-note")).toHaveLength(2);
    expect(within(t).queryByRole("button", { name: /^(Talk|Add|Watch|Pin)/ })).toBeNull();
    const overviewEl = screen.getByTestId("overview");
    expect(overviewEl.lastElementChild!.contains(t)).toBe(true);
    expect(screen.queryAllByTestId("tile-note")).toHaveLength(2);
  });
  it("falls back to the bucket's workspace before treating a note as unassigned", () => {
    const state = makeTestState();
    state.buckets.buckets.find(b => b.id === "b1")!.workspaceId = "rs";
    render(<Overview state={state} now={TEST_NOW} onOpenItem={vi.fn()} onOpenInflow={vi.fn()} onSeeWrapUp={vi.fn()} notes={[note({ workspaceId: undefined })]} onOpenNote={vi.fn()} />);
    expect(within(tile("rs")).getByTestId("tile-note")).toBeTruthy();
    expect(screen.queryByTestId("tile-unassigned-notes")).toBeNull();
  });
  it("has no No workspace tile when every note has a workspace, or there are no notes", () => {
    overview([note()]);
    expect(screen.queryByTestId("tile-unassigned-notes")).toBeNull();
    cleanup();
    overview();
    expect(screen.queryByTestId("tile-unassigned-notes")).toBeNull();
    cleanup();
    overview([]);
    expect(screen.queryByTestId("tile-unassigned-notes")).toBeNull();
  });
});

describe("note unread state", () => {
  it("isNoteUnread compares updatedAt with readAt", () => {
    expect(isNoteUnread(note({ updatedAt: 10 }))).toBe(true);
    expect(isNoteUnread(note({ updatedAt: 10, readAt: 9 }))).toBe(true);
    expect(isNoteUnread(note({ updatedAt: 10, readAt: 10 }))).toBe(false);
    expect(isNoteUnread(note({ updatedAt: 10, readAt: 11 }))).toBe(false);
  });
  const api = (markRead: NotesApi["markRead"]): NotesApi => ({ list: async () => [note()], get: async () => ({ ...note(), history: [] }), restore: async () => note(), markRead, setThread: async () => note() });
  it("markRead updates optimistically and calls the host", async () => {
    let release!: (n: Note) => void;
    const markRead = vi.fn(() => new Promise<Note>(r => { release = r; }));
    const a = api(markRead);
    const { result } = renderHook(() => useScoutNotes({ api: a }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    let p!: Promise<void>;
    act(() => { p = result.current.markRead("note-b1-st2"); });
    expect(markRead).toHaveBeenCalledWith("note-b1-st2");
    expect(isNoteUnread(result.current.notes[0]!)).toBe(false);
    await act(async () => { release(note()); await p; });
    expect(isNoteUnread(result.current.notes[0]!)).toBe(false);
    expect(result.current.error).toBeUndefined();
  });
  it("markRead rolls back, logs a structured event and sets error when the host fails", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = api(async () => { throw "boom"; });
    const { result } = renderHook(() => useScoutNotes({ api: a }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => { await result.current.markRead("note-b1-st2"); });
    expect(isNoteUnread(result.current.notes[0]!)).toBe(true);
    expect(result.current.error).toContain("boom");
    expect(spy).toHaveBeenCalledWith("scout-notes.mark_read_failed", expect.objectContaining({ id: "note-b1-st2", message: "boom" }));
    spy.mockRestore();
  });
});

describe("NoteMarkdown", () => {
  it("renders headings, bullets, bold and http links but never raw html or javascript links", () => {
    const { container } = render(<NoteMarkdown markdown={'## Title\n- **bold** item\n- [bad](javascript:alert(1)) <img src=x onerror=1>'} />);
    expect(container.querySelector("h3")?.textContent).toBe("Title");
    expect(container.querySelectorAll("li").length).toBe(2);
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("NoteThreadPanel", () => {
  const chat = { accounts: [{ id: "acc1", name: "Claude", provider: "claude" }], defaultAccount: "acc1" };
  const mkApi = (over: Partial<NotesApi> = {}): NotesApi => ({
    list: vi.fn(async () => [note()]),
    get: vi.fn(async () => ({ ...note(), history: [{ at: TEST_NOW - 86_400_000, markdown: "old" }] })),
    restore: vi.fn(async () => note({ markdown: "old" })),
    markRead: vi.fn(async () => note()),
    setThread: vi.fn(async (_id: string, threadId: string) => note({ threadId })),
    ...over,
  });
  const panel = (api: NotesApi, extra: Partial<Parameters<typeof NoteThreadPanel>[0]> = {}) =>
    render(<NoteThreadPanel note={note()} api={api} chat={chat} now={TEST_NOW} workspaceName="LiveCase" bucketName="School" onClose={vi.fn()} {...extra} />);
  const send = (text: string) => { fireEvent.change(screen.getByLabelText("Message the agent"), { target: { value: text } }); fireEvent.click(screen.getByRole("button", { name: "Send" })); };

  it("shows the note on the left and a Chat section on the right", async () => {
    panel(mkApi());
    expect(screen.getByRole("heading", { name: "School digests" })).toBeTruthy();
    expect(screen.getByText(/Updated 2 h ago by School/)).toBeTruthy();
    const left = screen.getByRole("region", { name: "Notepad" });
    expect(within(left).getByText("Burbank campus")).toBeTruthy();
    expect(within(left).getByText("Picture day").tagName).toBe("STRONG");
    expect(within(screen.getByRole("region", { name: "Chat" })).getByLabelText("Message the agent")).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("button", { name: /History/ })).toBeTruthy());
  });
  it("first message launches a thread with no project (the host uses Scout's internal workspace) and a prompt carrying the note id and the edit tool, then links it", async () => {
    agent.launchThread.mockResolvedValue("thr-1");
    const api = mkApi(); const onThreadLinked = vi.fn();
    panel(api, { onThreadLinked });
    send("remove the picture day line");
    await waitFor(() => expect(api.setThread).toHaveBeenCalledWith("note-b1-st2", "thr-1"));
    const arg = agent.launchThread.mock.calls[0]![0] as { project?: string; account: string; prompt: string };
    expect(arg.project).toBeUndefined();
    expect(arg.account).toBe("acc1");
    expect(arg.prompt).toContain("note-b1-st2");
    expect(arg.prompt).toContain("Burbank campus");
    expect(arg.prompt).toContain("remove the picture day line");
    expect(arg.prompt).toContain("freddai_scout_edit_note");
    expect(arg.prompt).toContain("empty string to clear it");
    await waitFor(() => expect(onThreadLinked).toHaveBeenCalled());
    expect(screen.queryByTestId("note-link-error")).toBeNull();
    expect(agent.queueMessage).not.toHaveBeenCalled();
    send("and add Monday");
    await waitFor(() => expect(agent.queueMessage).toHaveBeenCalledWith("thr-1", "and add Monday"));
    expect(agent.launchThread).toHaveBeenCalledTimes(1);
  });
  it("uses the note's bound thread for follow-ups without launching", async () => {
    agent.queueMessage.mockResolvedValue(undefined);
    panel(mkApi(), { note: note({ threadId: "thr-9" }) });
    send("clear it");
    await waitFor(() => expect(agent.queueMessage).toHaveBeenCalledWith("thr-9", "clear it"));
    expect(agent.launchThread).not.toHaveBeenCalled();
  });
  it("shows a visible error and logs scout.note.set_thread_failed when linking the thread fails, and the chat keeps working", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    agent.launchThread.mockResolvedValue("thr-2"); agent.queueMessage.mockResolvedValue(undefined);
    panel(mkApi({ setThread: vi.fn(async () => { throw "Unknown host command: scout_notes_set_thread"; }) }));
    send("update it");
    const line = await screen.findByTestId("note-link-error");
    expect(line.textContent).toBe("Couldn't link this chat to the notepad: Unknown host command: scout_notes_set_thread. Restart Scout to finish the update.");
    expect(line.getAttribute("role")).toBe("alert");
    expect(spy).toHaveBeenCalledWith("scout.note.set_thread_failed", expect.objectContaining({ noteId: "note-b1-st2", threadId: "thr-2" }));
    send("again");
    await waitFor(() => expect(agent.queueMessage).toHaveBeenCalledWith("thr-2", "again"));
    spy.mockRestore();
  });
  it("buildNotePrompt carries id, title, markdown, request and the tool instruction", () => {
    const p = buildNotePrompt(note(), "  clear it  ");
    for (const part of ["note-b1-st2", "School digests", "## Burbank campus", "clear it", "`freddai_scout_edit_note`", "`note_id`", "FULL new `markdown`", "one-line `summary`", "Never reply with the edited text only"]) expect(p).toContain(part);
    expect(buildNotePrompt(note({ markdown: "" }), "x")).toContain("(empty)");
  });
  it("restores a history entry after an inline confirm, with {id, at}", async () => {
    const api = mkApi(); const onRestored = vi.fn();
    panel(api, { onRestored });
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: /History/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^Restore version/ }));
    expect(api.restore).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(api.restore).toHaveBeenCalledWith("note-b1-st2", TEST_NOW - 86_400_000));
    await waitFor(() => expect(onRestored).toHaveBeenCalled());
  });
  it("shows host errors inline", async () => {
    const api = mkApi({ restore: vi.fn(async () => { throw "note history entry not found"; }) });
    vi.spyOn(console, "error").mockImplementation(() => {});
    panel(api);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: /History/ }));
    fireEvent.click(await screen.findByRole("button", { name: /^Restore version/ }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect((await screen.findByText("note history entry not found")).getAttribute("role")).toBe("alert");
  });
  it("opens the bucket, refreshes on window focus, and closes with Escape, the X and the backdrop", () => {
    const onOpenBucket = vi.fn(); const onClose = vi.fn(); const onRefresh = vi.fn();
    panel(mkApi(), { onOpenBucket, onClose, onRefresh });
    fireEvent.click(screen.getByRole("button", { name: /^Open bucket/ }));
    expect(onOpenBucket).toHaveBeenCalledWith("b1");
    fireEvent(window, new Event("focus"));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Close note" }));
    fireEvent.click(screen.getByTestId("note-thread-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});

describe("ScoutApp notes", () => {
  const host = (calls: string[]) => (cmd: string, args?: Record<string, unknown>) => {
    calls.push(cmd);
    if (cmd === "scout_notes_list") return Promise.resolve({ notes: [raw(note())] });
    if (cmd === "scout_notes_get") return Promise.resolve(raw(note(), [{ at: TEST_NOW - 1000, markdown: "older", proposalId: "p0" }]));
    if (cmd === "scout_sync_now") return Promise.resolve({ syncedAt: TEST_NOW, sources: [], matched: 0, proposed: 0, executed: 0, needsAgent: 0 });
    if (cmd === "scout_notes_mark_read") return Promise.resolve(raw(note()));
    if (cmd === "scout_notes_restore") return Promise.resolve(raw(note({ markdown: "older" })));
    return Promise.resolve(undefined);
  };
  it("loads notes from the host, opens the panel (Escape closes), and reloads after a sync", async () => {
    const calls: string[] = [];
    tauri.on = true; tauri.invoke.mockImplementation(host(calls));
    store.loadScoutState.mockResolvedValue(makeTestState());
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} onRunTriage={async () => {}} />);
    const btn = (await screen.findAllByTestId("tile-note"))[0]!;
    expect(tauri.invoke).toHaveBeenCalledWith("scout_notes_list", { params: {} });
    fireEvent.click(btn);
    expect(await screen.findByTestId("note-thread-overlay")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Chat" })).toBeTruthy();
    await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith("scout_notes_get", { params: { id: "note-b1-st2" } }));
    expect(within(screen.getByRole("region", { name: "Notepad" })).getByText("Burbank campus")).toBeTruthy();
    await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith("scout_notes_mark_read", { params: { id: "note-b1-st2" } }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("note-thread-overlay")).toBeNull();
    const before = calls.filter(c => c === "scout_notes_list").length;
    await act(async () => { fireEvent.click(screen.getByTestId("open-inflow")); });
    await waitFor(() => expect(calls.filter(c => c === "scout_notes_list").length).toBeGreaterThan(before));
  });
  it("a first chat message launches a thread, then persists it with scout_notes_set_thread {noteId, threadId}", async () => {
    const calls: string[] = [];
    tauri.on = true; tauri.invoke.mockImplementation(host(calls));
    agent.launchThread.mockResolvedValue("thr-5");
    store.loadScoutState.mockResolvedValue(makeTestState());
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} accounts={[{ id: "a1", name: "Agent", provider: "claude" }]} onRunTriage={async () => {}} />);
    fireEvent.click((await screen.findAllByTestId("tile-note"))[0]!);
    const chatPane = await screen.findByRole("region", { name: "Chat" });
    fireEvent.change(within(chatPane).getByLabelText("Message the agent"), { target: { value: "clear the note" } });
    fireEvent.click(within(chatPane).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith("scout_notes_set_thread", { params: { noteId: "note-b1-st2", threadId: "thr-5" } }));
    const prompt = (agent.launchThread.mock.calls[0]![0] as { prompt: string }).prompt;
    expect(prompt).toContain("note-b1-st2");
    expect(prompt).toContain("freddai_scout_edit_note");
  });
  it("an old host without scout_notes_set_thread shows the visible error line in the chat pane", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const calls: string[] = [];
    const base = host(calls);
    tauri.on = true; tauri.invoke.mockImplementation((cmd, args) => cmd === "scout_notes_set_thread" ? Promise.reject("Unknown host command: scout_notes_set_thread") : base(cmd, args));
    agent.launchThread.mockResolvedValue("thr-6");
    store.loadScoutState.mockResolvedValue(makeTestState());
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} accounts={[{ id: "a1", name: "Agent", provider: "claude" }]} onRunTriage={async () => {}} />);
    fireEvent.click((await screen.findAllByTestId("tile-note"))[0]!);
    const chatPane = await screen.findByRole("region", { name: "Chat" });
    fireEvent.change(within(chatPane).getByLabelText("Message the agent"), { target: { value: "x" } });
    fireEvent.click(within(chatPane).getByRole("button", { name: "Send" }));
    expect((await within(chatPane).findByTestId("note-link-error")).textContent).toContain("Restart Scout to finish the update.");
    expect(spy).toHaveBeenCalledWith("scout.note.set_thread_failed", expect.anything());
    spy.mockRestore();
  });
  it("does not call the host outside Tauri", () => {
    render(<ScoutApp state={makeTestState()} now={TEST_NOW} />);
    expect(tauri.invoke).not.toHaveBeenCalledWith("scout_notes_list", expect.anything());
    expect(screen.queryByTestId("tile-note")).toBeNull();
  });
});

const DOWN = "Freddai host is unavailable. Reopen the app to recover.";

describe("host retry", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  it("classifies the host-swap and storage-upgrade errors as transient only", () => {
    expect(isTransientHostError(new Error(DOWN))).toBe(true);
    expect(isTransientHostError("FREDDAI HOST IS UNAVAILABLE")).toBe(true);
    expect(isTransientHostError("Upgrading storage…")).toBe(true);
    expect(isTransientHostError(new Error("note not found"))).toBe(false);
  });
  it("withHostRetry logs each retry and the give-up", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const fn = vi.fn(async () => { throw new Error(DOWN); });
    const done = withHostRetry("scout_x", fn).catch(e => e as Error);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(((await done) as Error).message).toBe(DOWN);
    expect(fn).toHaveBeenCalledTimes(6);
    expect(warn).toHaveBeenCalledWith("scout.host_retry", expect.objectContaining({ command: "scout_x", attempt: 1, error: DOWN }));
    expect(err).toHaveBeenCalledWith("scout.host_retry_exhausted", expect.objectContaining({ command: "scout_x" }));
  });
  it("does not retry a non-transient error", async () => {
    const fn = vi.fn(async () => { throw new Error("note not found"); });
    await expect(withHostRetry("scout_x", fn)).rejects.toThrow("note not found");
    expect(fn).toHaveBeenCalledTimes(1);
  });
  it("useScoutNotes: a transient error then success clears the error and shows the data, with no error banner state while retrying", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const list = vi.fn<NotesApi["list"]>().mockRejectedValueOnce(new Error(DOWN)).mockRejectedValueOnce(new Error(DOWN)).mockResolvedValue([note()]);
    const api = { list, get: vi.fn(), restore: vi.fn(), markRead: vi.fn(), setThread: vi.fn() } as NotesApi;
    const { result } = renderHook(() => useScoutNotes({ api }));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(result.current.retrying).toBe(true);
    expect(result.current.error).toBeUndefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(list).toHaveBeenCalledTimes(3);
    expect(result.current.error).toBeUndefined();
    expect(result.current.retrying).toBe(false);
    expect(result.current.notes).toHaveLength(1);
  });
  it("useScoutNotes: exhausted retries expose the error, and reload() recovers", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const list = vi.fn<NotesApi["list"]>().mockRejectedValue(new Error(DOWN));
    const api = { list, get: vi.fn(), restore: vi.fn(), markRead: vi.fn(), setThread: vi.fn() } as NotesApi;
    const { result } = renderHook(() => useScoutNotes({ api }));
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(result.current.error).toBe(DOWN);
    expect(result.current.retrying).toBe(false);
    list.mockResolvedValue([note()]);
    await act(async () => { await result.current.reload(); });
    expect(result.current.error).toBeUndefined();
    expect(result.current.notes).toHaveLength(1);
  });
  it("useScoutNotes: reloads when the page becomes visible again after an error", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const list = vi.fn<NotesApi["list"]>().mockRejectedValueOnce(new Error("disk on fire")).mockResolvedValue([note()]);
    const api = { list, get: vi.fn(), restore: vi.fn(), markRead: vi.fn(), setThread: vi.fn() } as NotesApi;
    const { result } = renderHook(() => useScoutNotes({ api }));
    await waitFor(() => expect(result.current.error).toBe("disk on fire"));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(result.current.error).toBeUndefined());
    expect(result.current.notes).toHaveLength(1);
    expect(err).toHaveBeenCalled();
  });
  it("Overview never says 'all clear' or 'Nothing here' while host data is retrying or failed", () => {
    const empty = { ...makeTestState() };
    empty.items = { ...empty.items, items: [] };
    const show = (hostStatus?: React.ComponentProps<typeof Overview>["hostStatus"]) => render(<Overview state={empty} now={TEST_NOW} onOpenItem={vi.fn()} onOpenInflow={vi.fn()} onSeeWrapUp={vi.fn()} hostStatus={hostStatus} />);
    show();
    expect(screen.queryAllByText("All clear. Nothing needs you.").length).toBeGreaterThan(0);
    cleanup();
    show({ kind: "retrying" });
    expect(screen.queryAllByText("All clear. Nothing needs you.")).toHaveLength(0);
    expect(screen.queryAllByText(/all clear/)).toHaveLength(0);
    expect(screen.getAllByText("Reconnecting to your Mac…").length).toBeGreaterThan(0);
    cleanup();
    const onRetry = vi.fn();
    show({ kind: "error", message: DOWN, onRetry });
    expect(screen.queryAllByText("All clear. Nothing needs you.")).toHaveLength(0);
    expect(screen.queryAllByText(/all clear/)).toHaveLength(0);
    fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]!);
    expect(onRetry).toHaveBeenCalled();
  });
  it("ScoutApp: a failed automation/proposals load shows reconnecting then an error with Retry, never 'all clear'", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    tauri.on = true;
    let down = true;
    tauri.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "scout_auto_state" || cmd === "scout_auto_proposals") { if (down) throw new Error(DOWN); return cmd === "scout_auto_state" ? { buckets: [] } : { proposals: [] }; }
      if (cmd === "scout_notes_list") return { notes: [] };
      return undefined;
    });
    const empty = makeTestState();
    empty.items = { ...empty.items, items: [] };
    store.loadScoutState.mockResolvedValue(empty);
    render(<ScoutApp state={empty} now={TEST_NOW} onRunTriage={async () => {}} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(screen.getAllByTestId("host-reconnecting").length).toBeGreaterThan(0);
    expect(screen.queryAllByText("All clear. Nothing needs you.")).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(screen.getByTestId("host-load-error")).toBeTruthy();
    expect(screen.queryAllByText("All clear. Nothing needs you.")).toHaveLength(0);
    expect(screen.queryAllByText(/all clear/)).toHaveLength(0);
    down = false;
    await act(async () => { fireEvent.click(within(screen.getByTestId("host-load-error")).getByRole("button", { name: "Retry" })); await vi.advanceTimersByTimeAsync(100); });
    expect(screen.queryByTestId("host-load-error")).toBeNull();
    expect(screen.queryAllByText("All clear. Nothing needs you.").length).toBeGreaterThan(0);
  });
});
