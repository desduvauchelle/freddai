// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { ScoutPane } from "./ScoutPane";

const scoutRenders = vi.hoisted(() => ({ n: 0 }));
vi.mock("./ScoutApp", () => ({ ScoutApp: () => { scoutRenders.n++; return null; } }));
afterEach(() => { cleanup(); scoutRenders.n = 0; });

describe("ScoutPane", () => {
  it("does not re-render while its props keep their identity, and does when a real input changes", () => {
    const accounts: never[] = [], sessions: never[] = [], onOpenThread = () => {}, onReveal = () => {};
    const props = { accounts, sessions, onOpenThread, onReveal, native: true, dismissSignal: 0, intakeActive: false };
    const { rerender } = render(<ScoutPane {...props} />);
    const first = scoutRenders.n;
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 20; i++) rerender(<ScoutPane {...props} />);
    expect(scoutRenders.n).toBe(first);
    rerender(<ScoutPane {...props} sessions={[]} />);
    expect(scoutRenders.n).toBeGreaterThan(first);
  });
});
