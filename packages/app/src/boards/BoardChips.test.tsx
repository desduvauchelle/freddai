import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { BoardChips, boardChipLabel } from "./BoardChips";

describe("boardChipLabel", () => {
  it("does not repeat the word status after a title that already ends in it", () => {
    expect(boardChipLabel({ id: "b1", title: "Acme status", status: "ok", updated: "Updated 20 minutes ago" }, 0)).toBe("Open board Acme status, updated 20 minutes ago");
    expect(boardChipLabel({ id: "b1", title: "Acme status", status: "failed" }, 0)).toBe("Open board Acme status, refresh failed");
  });
  it("is just the title when there is nothing to say about freshness", () => {
    expect(boardChipLabel({ id: "b1", title: "Pipeline", status: "ok" }, 0)).toBe("Open board Pipeline");
  });
});

describe("BoardChips All boards", () => {
  afterEach(cleanup);
  const boards = [{ id: "b1", title: "Pipeline", status: "ok" as const, updated: "Updated 2 hours ago" }];
  it("icon variant: icon-only button after the last chip that calls onShowAll", () => {
    const onShowAll = vi.fn();
    render(<BoardChips label="Global boards" boards={boards} onOpen={() => {}} onShowAll={onShowAll} showAllAs="icon" />);
    const group = screen.getByRole("group", { name: "Global boards" });
    const buttons = within(group).getAllByRole("button");
    const all = within(group).getByRole("button", { name: "All boards" });
    expect(all.textContent).toBe("");
    expect(all.getAttribute("title")).toBe("All boards");
    expect(buttons[buttons.length - 1]).toBe(all);
    fireEvent.click(all);
    expect(onShowAll).toHaveBeenCalledTimes(1);
  });
  it("default variant keeps the text link", () => {
    render(<BoardChips label="Global boards" boards={boards} onOpen={() => {}} onShowAll={() => {}} />);
    expect(screen.getByRole("button", { name: "All boards" }).textContent).toBe("All boards");
  });
});
