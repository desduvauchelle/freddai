/**
 * NAV RETURN (desktop): what the user sees when going back to a thread / Master Chief while the host is slow, silent or failing.
 * (Started as the "before the fix" characterisation file; the assertions are now flipped to the desired behaviour. T3 (relaunch)
 * now pins the launch cache: the last known content is on screen before the first snapshot, and the host then replaces it.)
 *
 * These mount the REAL <DesktopApp /> against a mocked Tauri host (`invoke`) and record what the user can see
 * (and which nav-timing events fire) while the mocked host's answers are held back by the test.
 * Re-run: `pnpm vitest run src/desktop/nav-return` (from packages/app).
 * Set NAV_BASELINE_OUT=/abs/path/file.json to also write the recorded sequences as JSON evidence.
 *
 * WHAT THE FAKE HOST MIMICS (faithfully, from crates/core/src/runtime.rs `snapshot_since_options` /
 * `snapshot_for_desktop` and crates/core/src/desktop_snapshot.rs `session_value`):
 *  - `snapshot_since {revision, hostId, openThreads, loadedThreads}`; `openThreads` is the client's scope.
 *  - `whole` = open threads absent from `loadedThreads`; they are always sent with every message.
 *  - reply is `{unchanged:true}` when same host, revision == current and nothing is whole.
 *  - `full` when revision == 0 / other host / revision > current. Otherwise a delta: only sessions whose
 *    per-session revision is newer than the client's, plus `whole` ones; `sessionIds` lists every session.
 *  - open delta sessions carry only messages changed since the client's revision, and `messageIds` (the ids the client must end with).
 *  - a session NOT in `openThreads` is serialised with `messages: []` and `transcriptLoaded: false`; open ones with
 *    their messages and `transcriptLoaded: true` (`session_value(session, loaded)`). `summary.message_count` is always present.
 *  - the host computes the reply at the moment the request arrives (state at receipt); the test only delays DELIVERY.
 *  NOT mimicked: OPEN_WINDOW (40-message window / historyBefore; fixtures stay below it), tool-message compaction,
 *  the push event channel (`host://changed` is never fired; the app's own polling still runs), vault/build fields.
 *  The commander API (`commander_state`, `commander_proposals`) is a plain delayed/failing stub.
 *
 * jsdom has no layout: T4 stubs scrollHeight/clientHeight/scrollTop on the transcript viewport and says so.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navTimingEvents, resetNavTimingForTests, type NavTimingEvent } from "../diagnostics/nav-timing";
import { empty } from "./types";
import { DesktopApp } from "./DesktopApp";
import { homeThreadButton } from "./home-test-helpers";
import { resetCommanderStore } from "./commander/useCommander";
import { resetScrollMemory } from "./scroll-memory";
import { getDraft } from "./drafts";
import { createMemoryViewCacheInvoke, desktopScope, listKey, threadKey } from "../cache";

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: bridge.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));

// ---------------------------------------------------------------- fake host
type HostMessage = { id: string; role: string; text: string };
type HostSession = { id: string; title: string; project: string; messages: HostMessage[]; sessionRev: number; msgRev: Record<string, number> };
type Mode = "live" | "hold" | "fail";
type SinceArgs = { revision: number; hostId: string | null; openThreads: string[] | null; loadedThreads?: string[] | null };
type Logged = { phase: string; revision: number; hostId: string | null; openThreads: string[]; loadedThreads: string[] | null; reply: string };

const BOOT = "fake-host-boot";
/** The view cache the app talks to through the mocked bridge (memory fake of the Rust commands); `identity` is what `view_cache_identity` answers. */
let cacheInvoke = createMemoryViewCacheInvoke();
const cacheMode = { identity: "install-1" as string | null, noProjects: false, withAccount: false, reject: new Set<string>() };
const host = {
  revision: 10, sessions: new Map<string, HostSession>(), mode: { snap: "live" as Mode, chief: "live" as Mode },
  pending: [] as (() => void)[], log: [] as Logged[], phase: "init", chiefCalls: 0,
};
const line = (id: string, i: number) => `${id.toUpperCase()} line ${String(i).padStart(2, "0")}`;
function addSession(id: string, title: string, project: string, count: number) {
  host.sessions.set(id, { id, title, project, sessionRev: 1, msgRev: {}, messages: Array.from({ length: count }, (_, i) => ({ id: `${id}-m${i}`, role: i % 2 ? "assistant" : "user", text: line(id, i) })) });
}
function resetHost() {
  host.revision = 10; host.sessions.clear(); host.mode = { snap: "live", chief: "live" }; host.pending = []; host.log = []; host.phase = "init"; host.chiefCalls = 0;
  addSession("a", "Thread A", "Alpha", 12); addSession("b", "Thread B", "Alpha", 12); addSession("e", "Thread E", "Alpha", 0); addSession("ct", "Chief chat", "mc", 6);
}
/** A host-side change to a thread (new message), like the agent replying while the user looks elsewhere. */
function hostAppend(id: string, text: string) {
  const s = host.sessions.get(id)!; host.revision += 1;
  const m = { id: `${id}-m${s.messages.length}`, role: "assistant", text }; s.messages.push(m); s.sessionRev = host.revision; s.msgRev[m.id] = host.revision;
}
const sessionValue = (s: HostSession, loaded: boolean, messages: HostMessage[]) => ({
  id: s.id, title: s.title, project: s.project, account: cacheMode.withAccount ? "acct" : "", ...(cacheMode.withAccount ? { provider_id: "prov-1" } : {}), status: "done", updated: 100, pending: null, error: null,
  messages: loaded ? messages : [], transcriptLoaded: loaded,
  summary: { message_count: s.messages.length, user_message_count: Math.ceil(s.messages.length / 2), first_user_text: s.messages[0]?.text ?? "", last_assistant_text: s.messages.at(-1)?.text ?? "", last_message_at: 100 },
});
function snapshotSince(a: SinceArgs) {
  const open = a.openThreads ?? [], have = a.loadedThreads ?? null;
  const whole = have ? open.filter(id => host.sessions.has(id) && !have.includes(id)) : [];
  const sameHost = a.hostId === BOOT;
  if (sameHost && a.revision === host.revision && !whole.length) return { reply: { revision: host.revision, hostId: BOOT, unchanged: true }, kind: "unchanged" };
  const full = !sameHost || a.revision === 0 || a.revision > host.revision;
  const messageIds: Record<string, string[]> = {};
  const sessions = [...host.sessions.values()].filter(s => full || whole.includes(s.id) || s.sessionRev > a.revision).map(s => {
    const loaded = open.includes(s.id);
    let messages = s.messages;
    if (loaded && !full && !whole.includes(s.id)) { messageIds[s.id] = s.messages.map(m => m.id); messages = s.messages.filter(m => (s.msgRev[m.id] ?? 0) > a.revision); }
    return sessionValue(s, loaded, messages);
  });
  const reply = {
    ...empty, ...(cacheMode.withAccount ? { accounts: [{ id: "acct", name: "Codex", provider: "codex", color: "#888" }] } : {}), revision: host.revision, hostId: BOOT, full, sessionIds: [...host.sessions.keys()], sessions, ...(Object.keys(messageIds).length ? { messageIds } : {}),
    projects: cacheMode.noProjects ? [] : [{ id: "Alpha", name: "Alpha project", path: "/fixture/Alpha", color: "#888", policy: "inherit", account: null, last: null }, { id: "mc", name: "Master Chief", path: "/fixture/mc", color: "#777", policy: "inherit", account: null, last: null, kind: "commander" }],
  };
  return { reply, kind: full ? "full" : "delta" };
}
function deliver<T>(kind: "snap" | "chief", compute: () => T): Promise<T> {
  const mode = host.mode[kind];
  if (mode === "fail") return Promise.reject(new Error(`mock host unreachable (${kind})`));
  const value = JSON.parse(JSON.stringify(compute())) as T;
  if (mode === "hold") return new Promise<T>(resolve => host.pending.push(() => resolve(value)));
  return Promise.resolve(value);
}
const releaseHost = () => act(async () => { for (const f of host.pending.splice(0)) f(); await Promise.resolve(); });
function handle(command: string, args: Record<string, unknown> = {}): Promise<unknown> {
  if (command === "snapshot_since") {
    const a = args as unknown as SinceArgs;
    return deliver("snap", () => {
      const r = snapshotSince(a);
      host.log.push({ phase: host.phase, revision: a.revision, hostId: a.hostId, openThreads: [...(a.openThreads ?? [])], loadedThreads: a.loadedThreads ? [...a.loadedThreads] : null, reply: `${r.kind}${r.kind !== "unchanged" ? `(sessions=${((r.reply as { sessions?: unknown[] }).sessions ?? []).length})` : ""}` });
      return r.reply;
    });
  }
  if (command === "commander_state") return deliver("chief", () => { host.chiefCalls += 1; return { project: { id: "mc", name: "Master Chief", path: "/fixture/mc", objective: null, account: null, model: null }, thread_id: "ct", status: { needs_you: 0 } }; });
  if (command === "commander_proposals") return Promise.resolve([]);
  if (cacheMode.reject.has(command)) return Promise.reject(new Error(`host rejected ${command}: thread not found`));
  if (command === "updater_state") return Promise.resolve({ state: "idle" });
  if (command === "view_cache_identity") return cacheMode.identity === null ? Promise.reject("no identity") : Promise.resolve({ kind: "local", id: cacheMode.identity });
  if (command.startsWith("view_cache_")) return cacheInvoke(command, args);
  return Promise.resolve(null);
}

// ---------------------------------------------------------------- observation helpers
const report: Record<string, unknown> = {};
const seenEvents = new Set<NavTimingEvent>();
/** Nav-timing events that appeared since the previous call. */
function newEvents(): NavTimingEvent[] { const fresh = navTimingEvents().filter(e => !seenEvents.has(e)); fresh.forEach(e => seenEvents.add(e)); return fresh; }
const compact = (e: NavTimingEvent) => { const { ev, ...rest } = e; return `${ev}:${JSON.stringify(rest)}`; };

/** What the user sees of an open thread sheet: `loading-conversation` | `messages(n)` | `empty-conversation` | `no-sheet`. */
function threadState(title: string, prefix: string): string {
  const dialog = [...document.querySelectorAll<HTMLElement>("[role=dialog]")].find(d => d.textContent?.includes(title));
  if (!dialog) return "no-sheet";
  const text = dialog.textContent ?? "";
  const n = (text.match(new RegExp(`${prefix} line \\d\\d`, "g")) ?? []).length;
  if (text.includes("Loading conversation…")) return n ? `loading-conversation+messages(${n})` : "loading-conversation";
  if (text.includes("This conversation did not load")) return "did-not-load-alert";
  if (text.includes("Couldn't load this conversation")) return "load-failed";
  if (!n && text.includes("No messages yet.")) return "no-messages-yet";
  return n ? `messages(${n})` : "empty-conversation";
}
const dialogText = (title: string) => [...document.querySelectorAll<HTMLElement>("[role=dialog]")].find(d => d.textContent?.includes(title))?.textContent ?? "";
const dialogButton = (title: string, name: string) => {
  const dialog = [...document.querySelectorAll<HTMLElement>("[role=dialog]")].find(d => d.textContent?.includes(title));
  return [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(b => b.textContent === name);
};
/** What the user sees on the Master Chief page. */
function chiefState(): string {
  const view = document.querySelector<HTMLElement>("section.commander-view");
  if (!view) return "no-chief-page";
  const text = view.textContent ?? "";
  const banner = view.querySelector(".commander-error")?.textContent;
  const n = (text.match(/CT line \d\d/g) ?? []).length;
  const parts: string[] = [];
  if (text.includes("Say hello to")) parts.push("say-hello-to-chief");
  else if (view.querySelector(".commander-empty-chat")?.textContent?.includes("Loading…")) parts.push("chief-Loading…");
  if (text.includes("Loading conversation…")) parts.push("loading-conversation");
  if (n) parts.push(`messages(${n})`);
  if (banner) parts.push(`banner:${banner.slice(0, 70)}`);
  return parts.join(" + ") || "chief-page(other)";
}
/** Records the sequence of distinct states from now on (MutationObserver) plus an explicit first sample. */
function recorder(classify: () => string) {
  const t0 = performance.now(); const seq: { t: number; state: string }[] = [];
  const sample = () => { const state = classify(); if (seq.at(-1)?.state !== state) seq.push({ t: Math.round(performance.now() - t0), state }); };
  const mo = new MutationObserver(sample); mo.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
  sample();
  return { sample, stop() { sample(); mo.disconnect(); return seq.map(s => `${s.state}@${s.t}ms`); }, now: () => classify() };
}
const sleep = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
const click = (el: Element) => act(async () => { fireEvent.click(el); });
const closeSheet = async () => { await click(screen.getAllByRole("button", { name: "Close" })[0]); await waitFor(() => expect(document.querySelector("[role=dialog]")).toBeNull()); };
async function openFromHome(title: string) { await click(await homeThreadButton(title)); }
const openChiefPage = async () => {
  await click(await screen.findByRole("button", { name: "Settings" }));
  await screen.findByRole("navigation", { name: "Settings sections" });
  await click(document.querySelector("button[aria-label='Master Chief history']")!);
};
const goDashboard = () => click(screen.getAllByRole("button", { name: "Dashboard" })[0]);
const since = (phase: string) => host.log.filter(l => l.phase === phase);
const summarizeLog = (phase: string) => since(phase).map(l => `rev=${l.revision} open=[${l.openThreads}] loaded=${l.loadedThreads === null ? "null" : `[${l.loadedThreads}]`} -> ${l.reply}`);

beforeEach(() => {
  cacheInvoke = createMemoryViewCacheInvoke(); cacheMode.identity = "install-1"; cacheMode.noProjects = false; cacheMode.withAccount = false; cacheMode.reject = new Set();
  localStorage.clear(); resetHost(); resetNavTimingForTests(); seenEvents.clear(); resetCommanderStore(); resetScrollMemory();
  HTMLElement.prototype.scrollIntoView = vi.fn(); HTMLElement.prototype.hasPointerCapture = () => false;
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  bridge.invoke.mockReset().mockImplementation(handle);
});
afterEach(async () => { cleanup(); await new Promise(r => setTimeout(r, 40)); vi.unstubAllGlobals(); }); // the pause lets the unmount flush finish before the next test swaps the fake cache
afterAll(() => { if (process.env.NAV_BASELINE_OUT) writeFileSync(process.env.NAV_BASELINE_OUT, JSON.stringify(report, null, 2)); });

/** Open thread A, let it load, close it, open+close B, so the app has seen both transcripts once. */
async function warmUp(): Promise<{ warmBEvents: string[] }> {
  host.phase = "warm-A"; await openFromHome("Thread A");
  await waitFor(() => expect(threadState("Thread A", "A")).toBe("messages(12)"));
  await closeSheet();
  newEvents();
  host.phase = "warm-B"; await openFromHome("Thread B");
  await waitFor(() => expect(threadState("Thread B", "B")).toBe("messages(12)"));
  await closeSheet();
  return { warmBEvents: newEvents().map(compact) };
}

const events_T2_source = (r: { events: string[] }) => r.events.some(e => e.includes('"surface":"desktop.commander"') && e.includes('"state":"content"') && e.includes('"source":"store"'));

describe("desktop nav return (retained content, shared Master Chief, scroll memory, distinct states)", () => {
  it("T1: A -> B -> back to A: what A shows before the host answers", async () => {
    render(<DesktopApp />);
    await waitFor(() => expect(screen.getByRole("region", { name: "Home" })).toBeTruthy());
    const { warmBEvents } = await warmUp();
    newEvents();
    host.mode.snap = "hold"; host.phase = "return-A";
    const rec = recorder(() => threadState("Thread A", "A"));
    await openFromHome("Thread A");
    const immediately = rec.now();
    await sleep(250);
    const after250 = rec.now();
    const updatingWhileHeld = dialogText("Thread A").includes("Updating…");
    const heldCalls = since("return-A").length; // computed at request time, delivered only on release
    await releaseHost();
    await waitFor(() => expect(dialogText("Thread A")).not.toContain("Updating…"));
    await waitFor(() => expect(threadState("Thread A", "A")).toBe("messages(12)"));
    const sequence = rec.stop();
    const events = newEvents().map(compact);
    const calls = summarizeLog("return-A");
    report.T1 = { immediately, after250msHostSilent: after250, sequence, calls, events, warmupCalls: { A: summarizeLog("warm-A"), B: summarizeLog("warm-B") }, eventsWhenOpeningBLeavingA: warmBEvents };
    // DESIRED: A's last known transcript is visible at once (`messages(12)`), refreshed in place when the host answers.
    expect(immediately).toBe("messages(12)");
    expect(after250).toBe("messages(12)");
    // Never "Loading conversation…". A did not change while away, so the client still holds it in its raw snapshot (not just as a retained copy):
    // no "Updating…" marker is needed.
    expect(updatingWhileHeld).toBe(false);
    expect(sequence.some(x => x.startsWith("loading-conversation"))).toBe(false);
    // The scope change keeps the cursor: the refresh on return asks from the current revision (never 0) and says it holds A's transcript.
    const asked = since("return-A").find(c => c.openThreads.includes("a"))!;
    expect(asked.revision).toBeGreaterThan(0);
    expect(asked.loadedThreads).toContain("a");
    expect(since("warm-A").concat(since("warm-B"), since("return-A")).slice(1).every(c => c.revision > 0)).toBe(true);
    expect(heldCalls).toBeGreaterThan(0);
    // Leaving A no longer strips it from the raw snapshot (it did not change), so no `transcript_state` diagnostic for A fires while on B.
    expect(warmBEvents.some(e => e.startsWith("transcript_state:") && e.includes('"id":"a"'))).toBe(false);
    // DESIRED: straight from no sheet to A's messages, no loading state in between, and the nav timing reports `content` from the retained copy.
    expect(sequence.map(x => x.replace(/@.*/, ""))).toEqual(["no-sheet", "messages(12)"]);
    expect(events.some(e => e.includes("nav_timing") && e.includes('"id":"a"') && e.includes('"state":"content"'))).toBe(true); // content straight away (raw snapshot still holds A, so the source is not "retained")
    expect(events.some(e => e.includes("nav_timing") && e.includes('"id":"a"') && e.includes('"state":"loading"'))).toBe(false);
  }, 30000);

  it("T1b: same, but A received a new message on the host while the user was on B", async () => {
    render(<DesktopApp />);
    await waitFor(() => expect(screen.getByRole("region", { name: "Home" })).toBeTruthy());
    await warmUp();
    hostAppend("a", "A line 12 (arrived while away)");
    newEvents();
    host.mode.snap = "hold"; host.phase = "return-A";
    const rec = recorder(() => threadState("Thread A", "A"));
    await openFromHome("Thread A");
    const immediately = rec.now();
    await releaseHost();
    await waitFor(() => expect(threadState("Thread A", "A")).toBe("messages(13)"));
    const sequence = rec.stop();
    const shownText = dialogText("Thread A");
    report.T1b = { immediately, sequence, calls: summarizeLog("return-A"), events: newEvents().map(compact) };
    // DESIRED: the stale 12 messages are visible immediately instead of a loading line...
    expect(immediately).toBe("messages(12)");
    expect(sequence.some(x => x.startsWith("loading-conversation"))).toBe(false);
    // ...and then the host's version replaces them wholesale: the new message appears exactly once, nothing is duplicated.
    expect((shownText.match(/A line 12/g) ?? []).length).toBe(1);
    expect((shownText.match(/A line \d\d/g) ?? []).length).toBe(13);
    expect(sequence.map(x => x.replace(/@.*/, ""))).toEqual(["no-sheet", "messages(12)", "messages(13)"]);
  }, 30000);

  it("T2: Master Chief page -> Dashboard -> back: what the page shows before the host answers", async () => {
    render(<DesktopApp />);
    await waitFor(() => expect(screen.getByRole("region", { name: "Home" })).toBeTruthy());
    host.phase = "chief-first";
    const first = recorder(chiefState);
    await openChiefPage();
    await waitFor(() => expect(chiefState()).toBe("messages(6)"));
    const firstSequence = first.stop();
    await goDashboard();
    await waitFor(() => expect(chiefState()).toBe("no-chief-page"));
    newEvents();
    host.mode.chief = "hold"; host.mode.snap = "hold"; host.phase = "chief-return"; const callsBefore = host.chiefCalls;
    const rec = recorder(chiefState);
    await openChiefPage();
    const immediately = rec.now();
    await sleep(250);
    const after250 = rec.now();
    const chiefFetchesWhileHeld = host.chiefCalls - callsBefore;
    // Release the commander answer first, but keep the snapshot held: shows what is visible in between.
    host.mode.chief = "live"; await act(async () => { for (const f of host.pending.splice(0)) f(); await Promise.resolve(); }); host.mode.snap = "live";
    await sleep(150);
    const afterCommanderAnswerSnapshotSilent = rec.now();
    await releaseHost();
    await waitFor(() => expect(chiefState()).toBe("messages(6)"));
    const sequence = rec.stop();
    report.T2 = { firstVisitSequence: firstSequence, immediately, after250msHostSilent: after250, afterCommanderAnswerSnapshotSilent, sequence, calls: summarizeLog("chief-return"), events: newEvents().map(compact), chiefStateFetchesWhileHeld: chiefFetchesWhileHeld };
    // DESIRED (now true): the chief conversation (last known, from the shared store) is visible immediately; no bare "Loading…" at any point.
    expect(immediately).toBe("messages(6)");
    expect(after250).toBe("messages(6)");
    expect(sequence.some(x => x.includes("Loading…"))).toBe(false);
    expect(events_T2_source(report.T2 as { events: string[] })).toBe(true);
    expect(chiefFetchesWhileHeld).toBeGreaterThan(0);
    // Once commander_state answers the conversation shows (its thread stays loaded); the gap is the bare "Loading…" before that.
    expect(afterCommanderAnswerSnapshotSilent).toBe("messages(6)"); // the chief thread itself stays in scope via the dashboard, so only commander_state gates the page
  }, 30000);

  it("T3: relaunch (fresh mount) after a session that had content: the last known content shows before the first snapshot, then the host replaces it", async () => {
    const first = render(<DesktopApp />);
    await waitFor(() => expect(screen.getByRole("region", { name: "Home" })).toBeTruthy());
    await warmUp();
    first.unmount(); cleanup(); // unmount flushes the pending cache writes
    await sleep(100);
    const scope = desktopScope("install-1");
    expect(cacheInvoke.state.scopes.get(scope)?.has(listKey())).toBe(true);
    expect(cacheInvoke.state.scopes.get(scope)?.has(threadKey("a"))).toBe(true);
    // While the app was closed the host changed: A got a new message and lost an old one, B was deleted.
    hostAppend("a", "A line 12 (new on the host)");
    host.sessions.get("a")!.messages.splice(3, 1);
    host.sessions.delete("b"); host.revision += 1;
    newEvents(); resetNavTimingForTests(); seenEvents.clear();
    host.mode.snap = "hold"; host.mode.chief = "hold"; host.phase = "relaunch";
    const rowCount = () => document.querySelectorAll("[aria-label='Home'] .studio-row-open, [aria-label='Home'] .home-recent-open").length;
    const probe = () => {
      const home = document.querySelector("[aria-label='Home']");
      return `home=${home ? "present" : "absent"} threadRows=${rowCount()} indicator=${JSON.stringify(document.querySelector(".connection-indicator")?.textContent ?? null)}`;
    };
    const rec = recorder(probe);
    render(<DesktopApp />);
    await sleep(50);
    const at50 = rec.now();
    await openFromHome("Thread A"); // the previously open thread, from the cached list, host still silent
    const threadImmediately = threadState("Thread A", "A");
    const markerWhileSilent = dialogText("Thread A").includes("Updating…");
    await sleep(300);
    const at350 = rec.now();
    const pendingWhileHeld = host.pending.length;
    const bootBefore = newEvents().map(compact);
    expect(threadState("Thread A", "A")).toBe("messages(12)");
    // Before the host answers: cached rows are on screen, marked as updating; nothing the host would send was invented.
    expect(rowCount()).toBeGreaterThan(0);
    expect(threadImmediately).toBe("messages(12)");
    expect(markerWhileSilent).toBe(true);
    expect(at350).toContain('indicator="Updating…"');
    expect(screen.queryAllByText("Thread B").length).toBeGreaterThan(0); // still cached: the host has not said otherwise
    expect(pendingWhileHeld).toBeGreaterThan(0);
    expect(bootBefore.some(e => e.includes('"surface":"desktop.boot"') && e.includes('"state":"content"') && e.includes('"source":"disk"'))).toBe(true);
    expect(bootBefore.some(e => e.includes('"ev":"view_cache.hydrate"') || e.startsWith("view_cache.hydrate:"))).toBe(true);
    expect(bootBefore.some(e => e.includes('"surface":"desktop.thread"') && e.includes('"id":"a"') && e.includes('"source":"disk"'))).toBe(true);
    host.mode.snap = "live"; host.mode.chief = "live"; // the host is back: the first (revision 0) reply and the follow-up for the newly opened thread both answer
    await releaseHost();
    await waitFor(() => expect(threadState("Thread A", "A")).toBe("messages(12)"));
    await waitFor(() => expect(dialogText("Thread A")).not.toContain("Updating…"));
    const shown = dialogText("Thread A");
    expect((shown.match(/A line 12/g) ?? []).length).toBe(1);         // (a) the new message appears exactly once
    expect((shown.match(/A line 03/g) ?? []).length).toBe(0);         // (c) the message deleted on the host is gone
    expect((shown.match(/A line \d\d/g) ?? []).length).toBe(12);     // wholesale replacement: no duplicates, nothing merged
    await closeSheet();
    await waitFor(() => expect(screen.queryAllByText("Thread B")).toHaveLength(0)); // (b) deleted on the host: the row disappears...
    await waitFor(() => expect(cacheInvoke.state.scopes.get(scope)?.has(threadKey("b"))).toBe(false)); // ...and so does its cache entry
    await waitFor(() => expect(document.querySelector(".connection-indicator")).toBeNull());
    const sequence = rec.stop();
    // The cache is a view layer: the very first request is revision 0 and reports no held transcript.
    const firstRequest = since("relaunch")[0];
    expect(firstRequest.revision).toBe(0);
    expect(firstRequest.loadedThreads ?? []).toEqual([]);
    expect(since("relaunch").filter(l => l.revision === 0).every(l => (l.loadedThreads ?? []).length === 0)).toBe(true);
    report.T3 = {
      before: { note: "before the launch cache (recorded earlier)", at50msHostSilent: "home=present threadRows=0", at550msHostSilent: "home=present threadRows=0", firstSnapshot: "Home empty, desktop.boot loading until the first full snapshot, nothing cached" },
      after: { at50msHostSilent: at50, afterOpeningThreadA_hostSilent: threadImmediately, updatingMarkerWhileSilent: markerWhileSilent, at350msHostSilent: at350, pendingRequestsWhileHeld: pendingWhileHeld, eventsBeforeFirstAnswer: bootBefore, afterHostAnswer: { threadA: "messages(12) without the marker; new message once, deleted message gone", threadB: "row gone, cache entry removed" }, calls: summarizeLog("relaunch"), sequence },
    };
  }, 30000);

  it("T3b: no cache + silent host shows an explicit Loading… (never the empty-account copy); no cache + failing host shows an error with Retry; an empty account shows the empty copy", async () => {
    const homeEmpty = () => document.querySelector("[aria-label='Home'] .home-empty");
    // silent host, nothing cached
    host.mode.snap = "hold"; host.mode.chief = "hold";
    const silent = render(<DesktopApp />);
    await waitFor(() => expect(homeEmpty()?.textContent).toBe("Loading…"));
    await sleep(300);
    expect(homeEmpty()?.textContent).toBe("Loading…");
    expect(document.body.textContent).not.toContain("No projects yet");
    silent.unmount(); cleanup(); await releaseHost();
    // failing host, nothing cached
    host.mode.snap = "fail"; host.mode.chief = "live"; host.pending = [];
    render(<DesktopApp />);
    await waitFor(() => expect(homeEmpty()?.textContent).toContain("Couldn't load your threads: mock host unreachable (snap)"), { timeout: 5000 });
    expect(document.body.textContent).not.toContain("No projects yet");
    host.mode.snap = "live";
    await click([...document.querySelectorAll<HTMLButtonElement>("[aria-label='Home'] .home-empty button")].find(b => b.textContent === "Retry")!);
    await waitFor(() => expect(document.querySelectorAll("[aria-label='Home'] .studio-row-open, [aria-label='Home'] .home-recent-open").length).toBeGreaterThan(0));
    cleanup();
    // a genuinely empty account: the host answered with nothing
    host.sessions.clear(); cacheMode.noProjects = true; cacheInvoke = createMemoryViewCacheInvoke();
    render(<DesktopApp />);
    await waitFor(() => expect(homeEmpty()?.textContent).toContain("No projects yet"));
  }, 40000);

  it("T3c: cache unavailable behaves like no cache and says so once; another install's cache is never shown and is purged", async () => {
    cacheInvoke = createMemoryViewCacheInvoke({ unavailable: true });
    host.mode.snap = "hold"; host.mode.chief = "hold";
    const first = render(<DesktopApp />);
    await waitFor(() => expect(document.querySelector("[aria-label='Home'] .home-empty")?.textContent).toBe("Loading…"));
    await sleep(200);
    await releaseHost();
    await waitFor(() => expect(document.querySelectorAll("[aria-label='Home'] .studio-row-open, [aria-label='Home'] .home-recent-open").length).toBeGreaterThan(0));
    await sleep(1300); // past the write debounce: the failed writes must not repeat the event
    first.unmount(); cleanup(); await sleep(50);
    const events = navTimingEvents().filter(e => e.ev === "view_cache.disabled" || e.ev === "view_cache.error");
    expect(events.filter(e => e.ev === "view_cache.disabled")).toHaveLength(1);
    expect(events.filter(e => e.ev === "view_cache.error")).toHaveLength(0);
    // scope isolation: install-1 wrote a cache; the same data root now reports install-2
    cacheInvoke = createMemoryViewCacheInvoke(); resetNavTimingForTests(); host.mode.snap = "live"; host.mode.chief = "live";
    const a = render(<DesktopApp />);
    await waitFor(() => expect(document.querySelectorAll("[aria-label='Home'] .studio-row-open, [aria-label='Home'] .home-recent-open").length).toBeGreaterThan(0));
    a.unmount(); cleanup(); await sleep(100);
    expect(cacheInvoke.state.scopes.has(desktopScope("install-1"))).toBe(true);
    cacheMode.identity = "install-2"; host.mode.snap = "hold"; host.mode.chief = "hold";
    render(<DesktopApp />);
    await sleep(200);
    expect(document.querySelectorAll("[aria-label='Home'] .studio-row-open, [aria-label='Home'] .home-recent-open").length).toBe(0);
    expect(document.querySelector("[aria-label='Home'] .home-empty")?.textContent).toBe("Loading…");
    await waitFor(() => expect(cacheInvoke.state.scopes.has(desktopScope("install-1"))).toBe(false)); // orphan scopes are purged at startup
    await releaseHost();
  }, 40000);

  it("T3d: relaunch while the host rejects: the cached rows and thread stay, the offline indicator shows, and nothing says the account is empty", async () => {
    const first = render(<DesktopApp />);
    await waitFor(() => expect(screen.getByRole("region", { name: "Home" })).toBeTruthy());
    await warmUp();
    first.unmount(); cleanup(); await sleep(100);
    host.mode.snap = "fail"; host.mode.chief = "fail"; host.phase = "relaunch-fail";
    const rowCount = () => document.querySelectorAll("[aria-label='Home'] .studio-row-open, [aria-label='Home'] .home-recent-open").length;
    render(<DesktopApp />);
    await waitFor(() => expect(rowCount()).toBeGreaterThan(0));
    await waitFor(() => expect(document.querySelector(".connection-indicator")?.textContent).toContain("Can't reach Freddai"), { timeout: 8000 });
    expect(rowCount()).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain("No projects yet");
    await openFromHome("Thread A");
    expect(threadState("Thread A", "A")).toBe("messages(12)");
  }, 30000);

  it("T3e: cache-only view (host silent): typing and a draft are kept; a send that the host rejects shows the error loudly with the draft restored; destructive actions are blocked; the first snapshot without the open thread falls back without a blank pane", async () => {
    cacheMode.withAccount = true;
    const first = render(<DesktopApp />);
    await waitFor(() => expect(screen.getByRole("region", { name: "Home" })).toBeTruthy());
    await warmUp();
    first.unmount(); cleanup(); await sleep(100);
    host.sessions.delete("a"); host.revision += 1; // the host no longer has A
    host.mode.snap = "hold"; host.mode.chief = "hold"; host.phase = "relaunch-e";
    render(<DesktopApp />);
    await waitFor(() => expect(document.querySelector(".connection-indicator")?.textContent).toBe("Updating…"));
    await openFromHome("Thread A");
    expect(threadState("Thread A", "A")).toBe("messages(12)");
    const sheetBox = () => [...document.querySelectorAll<HTMLElement>("[role=dialog]")].find(d => d.textContent?.includes("Thread A"))!.querySelector<HTMLTextAreaElement>("textarea[aria-label='Message agent']")!;
    const box = sheetBox();
    await act(async () => { fireEvent.change(box, { target: { value: "draft typed while cache-only" } }); });
    expect(box.value).toBe("draft typed while cache-only");
    // 1. The send goes to the host (never silently dropped); the host rejects it: loud error, draft restored.
    cacheMode.reject = new Set(["launch", "queue_message", "thread_action"]);
    const calls = () => bridge.invoke.mock.calls.filter(c => ["launch", "queue_message", "steer_message"].includes(String(c[0])));
    await click(dialogButton("Thread A", "Send message") ?? [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button[aria-label='Send message']")][0]);
    await waitFor(() => expect(calls().length).toBe(1));
    await waitFor(() => expect(document.body.textContent).toContain("thread not found"));
    expect(document.querySelector("[role=alert]")).toBeTruthy();
    await waitFor(() => expect(sheetBox().value).toBe("draft typed while cache-only"));
    // 2. Delete/archive of a cache-only row never reaches the host.
    const trigger = [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button[aria-label='Thread actions']")][0];
    for (const item of [/^Archive/, /^Delete/]) {
      await act(async () => { fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false }); });
      await click(await screen.findByRole("menuitem", { name: item }));
      await waitFor(() => expect(document.body.textContent).toContain("Still updating from the host"));
      expect(screen.queryByText("Delete permanently")).toBeNull();
    }
    expect(bridge.invoke.mock.calls.filter(c => c[0] === "thread_action")).toHaveLength(0);
    // 3. The host answers without thread A: the sheet goes away and Home shows the remaining threads (no blank pane, no crash); the draft stays stored.
    host.mode.snap = "live"; host.mode.chief = "live";
    await releaseHost();
    await waitFor(() => expect(document.querySelector(".connection-indicator")).toBeNull());
    await waitFor(() => expect(threadState("Thread A", "A")).toBe("no-sheet"));
    expect(screen.getByRole("region", { name: "Home" })).toBeTruthy();
    await waitFor(() => expect(screen.queryAllByText("Thread A")).toHaveLength(0));
    expect(screen.queryAllByText("Thread B").length).toBeGreaterThan(0);
    expect(getDraft("a")).toBe("draft typed while cache-only");
  }, 40000);

  it("T4: scroll A up, leave, return: restored or pinned to the bottom? (layout stubbed: jsdom has none)", async () => {
    // jsdom measures nothing, so give the transcript viewport a fixed geometry and a plain writable scrollTop.
    const tops = new WeakMap<Element, number>();
    const isViewport = (el: Element) => el.classList.contains("chat-transcript");
    const proto = HTMLElement.prototype;
    const original = { sh: Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight"), ch: Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight"), st: Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop") };
    Object.defineProperty(Element.prototype, "scrollHeight", { configurable: true, get() { return isViewport(this) ? 2000 : original.sh?.get?.call(this) ?? 0; } });
    Object.defineProperty(Element.prototype, "clientHeight", { configurable: true, get() { return isViewport(this) ? 400 : original.ch?.get?.call(this) ?? 0; } });
    Object.defineProperty(Element.prototype, "scrollTop", { configurable: true, get() { return isViewport(this) ? tops.get(this) ?? 0 : original.st?.get?.call(this) ?? 0; }, set(v: number) { if (isViewport(this)) tops.set(this, v); else original.st?.set?.call(this, v); } });
    void proto;
    try {
      render(<DesktopApp />);
      await waitFor(() => expect(screen.getByRole("region", { name: "Home" })).toBeTruthy());
      host.phase = "scroll-A"; await openFromHome("Thread A");
      await waitFor(() => expect(threadState("Thread A", "A")).toBe("messages(12)"));
      const viewportOf = () => [...document.querySelectorAll("[role=dialog] .chat-transcript")].at(-1) as HTMLElement;
      const initialTop = viewportOf().scrollTop;
      await act(async () => { viewportOf().scrollTop = 300; viewportOf().dispatchEvent(new Event("freddai:user-scroll")); viewportOf().dispatchEvent(new Event("scroll")); });
      const afterUserScroll = viewportOf().scrollTop;
      await closeSheet();
      await openFromHome("Thread B"); await waitFor(() => expect(threadState("Thread B", "B")).toBe("messages(12)")); await closeSheet();
      host.phase = "scroll-return"; await openFromHome("Thread A");
      await waitFor(() => expect(threadState("Thread A", "A")).toBe("messages(12)"));
      await sleep(200);
      const returnTop = viewportOf().scrollTop;
      report.T4 = { note: "layout stubbed: scrollHeight=2000 clientHeight=400 on .chat-transcript; bottom = 2000", initialTopOnFirstOpen: initialTop, afterUserScrolledTo300: afterUserScroll, topOnReturn: returnTop };
      // DESIRED (now true): returnTop === 300 (the reader's position is remembered per thread, as distance from the bottom).
      expect(afterUserScroll).toBe(300);
      expect(returnTop).toBe(300);
      // Pinned readers still land at the bottom: the first open of a thread nobody scrolled is pinned.
      expect(initialTop).toBe(2000);
    } finally {
      if (original.sh) Object.defineProperty(Element.prototype, "scrollHeight", original.sh);
      if (original.ch) Object.defineProperty(Element.prototype, "clientHeight", original.ch);
      if (original.st) Object.defineProperty(Element.prototype, "scrollTop", original.st);
    }
  }, 30000);

  it("T5: empty vs loading vs silent host vs failed host (with and without a retained copy), each with Retry", async () => {
    addSession("f", "Thread F", "Alpha", 12); // never opened before (a second never-held thread for the failure case)
    render(<DesktopApp />);
    await waitFor(() => expect(screen.getByRole("region", { name: "Home" })).toBeTruthy());
    // Only A has ever been held; B and F have not.
    host.phase = "warm-A"; await openFromHome("Thread A");
    await waitFor(() => expect(threadState("Thread A", "A")).toBe("messages(12)"));
    await closeSheet();
    // (a) a genuinely empty thread, host live: an explicit quiet empty state, not a blank pane
    host.phase = "empty-E"; await openFromHome("Thread E");
    await waitFor(() => expect(dialogText("Thread E")).toContain("No messages yet."));
    const emptyThread = threadState("Thread E", "E");
    await closeSheet();
    // (b) host never answers (held) for > 3s on a thread with no retained copy
    host.mode.snap = "hold"; host.phase = "silent-B"; newEvents();
    const rec = recorder(() => threadState("Thread B", "B"));
    await openFromHome("Thread B");
    const silentAt0 = rec.now();
    await sleep(3400);
    const silentAt3400 = rec.now();
    const silentRetry = !!dialogButton("Thread B", "Retry");
    const silentSequence = rec.stop(); const silentEvents = newEvents().map(compact);
    await closeSheet(); await releaseHost();
    // (c) host rejects every snapshot_since, thread with no retained copy (F): says why, with Retry; Retry works once the host is back
    host.mode.snap = "fail"; host.phase = "fail-F"; newEvents();
    const rec2 = recorder(() => threadState("Thread F", "F"));
    await openFromHome("Thread F");
    await waitFor(() => expect(threadState("Thread F", "F")).toBe("load-failed"), { timeout: 5000 });
    const failText = dialogText("Thread F");
    const failRetry = !!dialogButton("Thread F", "Retry");
    host.mode.snap = "live";
    await click(dialogButton("Thread F", "Retry")!);
    await waitFor(() => expect(threadState("Thread F", "F")).toBe("messages(12)"));
    const failSequence = rec2.stop(); const failEvents = newEvents().map(compact);
    await closeSheet();
    // A changes on the host while the user is on B: that poll hands the client A without its transcript, so A is only a retained copy.
    hostAppend("a", "A line 12 (arrived while away)");
    await openFromHome("Thread B");
    await waitFor(() => expect(threadState("Thread B", "B")).toBe("messages(12)"));
    await closeSheet();
    host.mode.snap = "fail";
    // (d) the same failure on a thread we only hold as a retained copy (A): its messages stay, with a small notice and Retry; plus the persistent connection indicator
    await openFromHome("Thread A");
    await waitFor(() => expect(dialogText("Thread A")).toContain("Couldn't refresh"), { timeout: 5000 });
    const retainedFailState = threadState("Thread A", "A");
    const retainedFailRetry = !!dialogButton("Thread A", "Retry");
    await waitFor(() => expect(document.querySelector(".connection-indicator")?.textContent).toContain("Can't reach Freddai"), { timeout: 5000 });
    const indicator = document.querySelector(".connection-indicator")?.textContent ?? "";
    host.mode.snap = "live";
    await click(dialogButton("Thread A", "Retry")!);
    await waitFor(() => expect(dialogText("Thread A")).not.toContain("Couldn't refresh"));
    await waitFor(() => expect(document.querySelector(".connection-indicator")).toBeNull());
    await closeSheet();
    // (e) commander_state fails
    host.mode.chief = "fail";
    await openChiefPage(); await sleep(400);
    const chiefFail = chiefState();
    report.T5 = { genuinelyEmptyThread: { state: emptyThread }, hostSilent: { at0: silentAt0, at3400ms: silentAt3400, retryButton: silentRetry, sequence: silentSequence, events: silentEvents }, hostFailsNoRetainedCopy: { text: failText.slice(0, 160), retryButton: failRetry, sequence: failSequence, events: failEvents }, hostFailsRetainedCopy: { state: retainedFailState, retryButton: retainedFailRetry, connectionIndicator: indicator }, chiefStateFails: chiefFail };
    // EMPTY: transcript loaded with zero messages is an explicit, quiet "No messages yet." (distinct from loading and from errors).
    expect(emptyThread).toBe("no-messages-yet");
    // LOADING: no content and a request in flight.
    expect(silentAt0).toBe("loading-conversation");
    // SILENT HOST: after 3 s the alert stays, but now offers Retry.
    expect(silentAt3400).toBe("did-not-load-alert");
    expect(silentRetry).toBe(true);
    // FAILED, nothing retained: "Couldn't load this conversation: <reason>" plus Retry.
    expect(failText).toContain("Couldn't load this conversation: mock host unreachable (snap)");
    expect(failRetry).toBe(true);
    // FAILED, content retained: the last loaded messages stay on screen with a notice and Retry; a persistent indicator says the host is unreachable.
    expect(retainedFailState).toBe("messages(12)");
    expect(retainedFailRetry).toBe(true);
    expect(indicator).toContain("Retry");
  }, 40000);

  it("T6: a scope change never costs a full resync (open A -> open B -> back to A, with a message added to A and a thread deleted while away)", async () => {
    addSession("d", "Thread D", "Alpha", 3);
    render(<DesktopApp />);
    await waitFor(() => expect(screen.getByRole("region", { name: "Home" })).toBeTruthy());
    await warmUp();
    // Only the very first request starts from revision 0; every scope change after it keeps the cursor and the host never answers with a full snapshot.
    expect(host.log[0].revision).toBe(0);
    expect(host.log.length).toBeGreaterThan(2);
    expect(host.log.slice(1).every(l => l.revision > 0 && l.hostId === BOOT)).toBe(true);
    expect(host.log.slice(1).some(l => l.reply.startsWith("full"))).toBe(false);
    expect(screen.queryAllByText("Thread D").length).toBeGreaterThan(0); // D is listed before it is deleted
    // While the user is away: A gets a message, D is deleted.
    hostAppend("a", "A line 12 (arrived while away)");
    host.sessions.delete("d"); host.revision += 1;
    host.phase = "return-A";
    await openFromHome("Thread A");
    await waitFor(() => expect(threadState("Thread A", "A")).toBe("messages(13)"));
    const shownText = dialogText("Thread A");
    expect((shownText.match(/A line 12/g) ?? []).length).toBe(1);
    expect((shownText.match(/A line 00/g) ?? []).length).toBe(1);
    const back = since("return-A");
    expect(back.length).toBeGreaterThan(0);
    expect(back.every(l => l.revision > 0)).toBe(true);
    expect(back.some(l => l.reply.startsWith("full"))).toBe(false);
    await closeSheet();
    expect(screen.queryAllByText("Thread D")).toHaveLength(0);
    // Leave to B and come back once more: still no resync, A unchanged, still exactly 13 messages.
    host.phase = "return-A-2";
    await openFromHome("Thread B");
    await waitFor(() => expect(threadState("Thread B", "B")).toBe("messages(12)"));
    await closeSheet();
    await openFromHome("Thread A");
    await waitFor(() => expect(threadState("Thread A", "A")).toBe("messages(13)"));
    expect(since("return-A-2").every(l => l.revision > 0 && !l.reply.startsWith("full"))).toBe(true);
    await closeSheet();
  }, 40000);
});
