// @vitest-environment jsdom
import { cleanup, render as rtlRender } from "@testing-library/react";
import { memo, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestState, TEST_NOW } from "./overview/test-state";
import { TitlebarHost } from "./overview/test-menu";

const render = (ui: ReactElement) => rtlRender(ui, { wrapper: TitlebarHost });
const seen = vi.hoisted(() => ({ props: [] as Record<string, unknown>[] }));
vi.mock("./store", () => ({ readMailPreview: vi.fn(), loadScoutState: vi.fn(), saveItems: vi.fn(async () => {}), saveBuckets: vi.fn(async () => {}), saveChecks: vi.fn(async () => {}), saveSourcePrefs: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/api/core", async importOriginal => ({ ...(await importOriginal<typeof import("@tauri-apps/api/core")>()), isTauri: () => false, invoke: vi.fn(async () => undefined) }));
vi.mock("../scout-inbox/SourcesPane", () => ({ SourcesPane: () => null }));
// Same memo wrapper as the real component: a render here is a render of the inbox.
vi.mock("./inflow/InflowInbox", () => ({ InflowInbox: memo((p: Record<string, unknown>) => { seen.props.push(p); return null; }) }));
import { ScoutApp } from "./ScoutApp";

beforeEach(() => { seen.props = []; vi.spyOn(console, "error").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {}); vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("ScoutApp to the Inflow inbox", () => {
  it("hands the inbox the same props, and renders it 0 more times, when only the host sessions change (the ~1/s push)", () => {
    const state = makeTestState();
    const el = (sessions: { id: string; status: string }[]) => <ScoutApp state={state} now={TEST_NOW} initialView={{ kind: "inflow_inbox" }} sessions={sessions as never} />;
    const { rerender } = render(el([]));
    const first = seen.props.length;
    expect(first).toBeGreaterThan(0);
    const before = seen.props.at(-1)!;
    for (let n = 1; n <= 3; n++) rerender(el([{ id: `t${n}`, status: "running" }]));
    const changed = Object.keys(before).filter(k => !Object.is(before[k], seen.props.at(-1)![k]));
    expect(changed).toEqual([]);
    expect(seen.props.length).toBe(first);
  });
});
