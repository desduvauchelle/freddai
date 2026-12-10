import { cleanup, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { HomeView } from "./HomeView";
import { resolveHomeLaunch } from "./home-launch";
import { resetDrafts } from "./drafts";
import type { Account, Project } from "./types";

let chief: { state: { thread_id: string; project: { name: string } } | null; loaded: boolean } = { state: { thread_id: "chief-1", project: { name: "Master Chief" } }, loaded: true };
vi.mock("./commander/useCommander", () => ({ useCommander: () => ({ ...chief, proposals: [], todos: [], activity: [], error: "", refresh: async () => {}, exists: true }) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => ({ date: "", summary: null, running: false, error: null, threads: 0 })) }));
vi.mock("./Dormouse", () => ({ Dormouse: () => null }));
vi.mock("./VoiceControls", () => ({ MicButton: () => null, VoiceNotice: () => null }));
HTMLElement.prototype.scrollIntoView ??= () => {};
afterEach(() => { cleanup(); resetDrafts(); localStorage.clear(); });

const account: Account = { id: "a", name: "Main", provider: "claude", color: "#fff" };
const project: Project = { id: "alpha", name: "Alpha", path: "/p/alpha", color: "#888", policy: "inherit", account: null, last: null };
const base = (over: Record<string, unknown>): Record<string, unknown> => ({
  sessions: [], projects: [project], accounts: [account], now: Date.now(), canCreate: true, native: true,
  onNewThread: vi.fn(), onOpenThread: vi.fn(), onTogglePin: vi.fn(), resolveLaunch: vi.fn((id: string) => resolveHomeLaunch({ accounts: [account], projects: [project], sessions: [], preferences: { last_selected: "a" } } as never, id, "bypass")), onAddProject: vi.fn(), onCreateThread: vi.fn(),
  commander: { onOpen: vi.fn(), onSend: vi.fn(async () => {}) }, ...over,
});

it("Studio asks the host to load the Master Chief thread transcript, and releases it on unmount", () => {
  const onWatchThreads = vi.fn();
  const { unmount } = render(<HomeView {...(base({ onWatchThreads, renderThread: (id: string) => <div data-testid="convo">{id}</div> }) as ComponentProps<typeof HomeView>)} />);
  expect(screen.getByTestId("convo").textContent).toBe("chief-1");
  expect(onWatchThreads).toHaveBeenLastCalledWith(["chief-1"]);
  unmount();
  expect(onWatchThreads).toHaveBeenLastCalledWith([]);
});

it("Studio shows a loading state while Master Chief state is loading", () => {
  chief = { state: null, loaded: false };
  render(<HomeView {...(base({ onWatchThreads: vi.fn(), renderThread: () => <div /> }) as ComponentProps<typeof HomeView>)} />);
  expect(screen.getByText(/Loading Master Chief/)).toBeTruthy();
  chief = { state: { thread_id: "chief-1", project: { name: "Master Chief" } }, loaded: true };
});
