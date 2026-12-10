import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScoutChatResizer } from "./ScoutChatResizer";
import { SCOUT_CHAT_WIDTH_KEY, clampScoutChatWidth, readScoutChatWidth, scoutChatMaxWidth, writeScoutChatWidth } from "../scoutChatWidth";

beforeEach(() => { Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true }); localStorage.clear(); });
afterEach(cleanup);

describe("scout chat width", () => {
  it("clamps between 320px and 60% of the window", () => {
    expect(scoutChatMaxWidth(1600)).toBe(960);
    expect(clampScoutChatWidth(100, 1600)).toBe(320);
    expect(clampScoutChatWidth(5000, 1600)).toBe(960);
    expect(clampScoutChatWidth(500, 1600)).toBe(500);
    expect(scoutChatMaxWidth(400)).toBe(320);
  });
  it("persists and restores through storage, ignoring junk", () => {
    expect(readScoutChatWidth(localStorage)).toBe(360);
    writeScoutChatWidth(localStorage, 480.4);
    expect(localStorage.getItem(SCOUT_CHAT_WIDTH_KEY)).toBe("480");
    expect(readScoutChatWidth(localStorage)).toBe(480);
    localStorage.setItem(SCOUT_CHAT_WIDTH_KEY, "abc");
    expect(readScoutChatWidth(localStorage)).toBe(360);
  });
});

describe("ScoutChatResizer", () => {
  it("is an accessible vertical separator", () => {
    render(<ScoutChatResizer width={400} onChange={vi.fn()} />);
    const sep = screen.getByRole("separator", { name: "Resize Scout chat" });
    expect(sep.getAttribute("aria-orientation")).toBe("vertical");
    expect(sep.getAttribute("aria-valuenow")).toBe("400");
    expect(sep.getAttribute("aria-valuemin")).toBe("320");
    expect(sep.getAttribute("aria-valuemax")).toBe("960");
  });
  it("arrow keys resize (left widens) and clamp", () => {
    const onChange = vi.fn();
    render(<ScoutChatResizer width={400} onChange={onChange} />);
    const sep = screen.getByRole("separator");
    fireEvent.keyDown(sep, { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith(424, true);
    fireEvent.keyDown(sep, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith(376, true);
    fireEvent.keyDown(sep, { key: "Home" });
    expect(onChange).toHaveBeenLastCalledWith(320, true);
    fireEvent.keyDown(sep, { key: "End" });
    expect(onChange).toHaveBeenLastCalledWith(960, true);
  });
  it("dragging left widens live and persists on release", () => {
    const onChange = vi.fn();
    render(<ScoutChatResizer width={400} onChange={onChange} />);
    const sep = screen.getByRole("separator");
    fireEvent.pointerDown(sep, { button: 0, pointerId: 1, clientX: 1000 });
    fireEvent.pointerMove(sep, { pointerId: 1, clientX: 900 });
    expect(onChange).toHaveBeenLastCalledWith(500, false);
    fireEvent.pointerUp(sep, { pointerId: 1, clientX: 900 });
    expect(onChange).toHaveBeenLastCalledWith(500, true);
  });
});
