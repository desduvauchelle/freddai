import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectPill } from "./ProjectPill";
import { BoardTab } from "./desktop/manager/BoardTab";
import { SubThreads } from "./desktop/commander/SubThreads";

afterEach(() => { cleanup(); localStorage.clear(); });
beforeEach(() => localStorage.clear());

const dot = (c: HTMLElement) => c.querySelector<HTMLElement>(".project-pill-dot")!;

describe("ProjectPill", () => {
  it("paints the left dot with the project colour and falls back to the muted token", () => {
    const { container, rerender } = render(<ProjectPill name="Finance" color="#ff0000" />);
    expect(dot(container).style.background).toBe("rgb(255, 0, 0)");
    expect(container.querySelector(".project-pill")!.firstElementChild).toBe(dot(container));
    rerender(<ProjectPill name="Finance" />);
    expect(dot(container).style.background).toBe("var(--muted-foreground)");
  });
  it("applies the Uppercase project names setting, and defaults the title to the formatted name", () => {
    localStorage.setItem("freddai.projectNameUppercase", "true");
    const { container } = render(<ProjectPill name="Finance" />);
    const pill = container.querySelector<HTMLElement>(".project-pill")!;
    expect(pill.textContent).toBe("FINANCE");
    expect(pill.title).toBe("FINANCE");
  });
  it("honours an explicit uppercase override and title", () => {
    const { container } = render(<ProjectPill name="Finance" uppercase title="Open Finance" />);
    expect(container.textContent).toBe("FINANCE");
    expect(container.querySelector<HTMLElement>(".project-pill")!.title).toBe("Open Finance");
  });
  it("renders nothing for an empty name", () => {
    for (const name of [null, undefined, ""]) { const { container } = render(<ProjectPill name={name} />); expect(container.innerHTML).toBe(""); cleanup(); }
  });
  it("renders a span by default and a button when onClick is given", () => {
    const { container, rerender } = render(<ProjectPill name="Finance" />);
    expect(container.querySelector("span.project-pill")).toBeTruthy();
    expect(container.querySelector("button")).toBeNull();
    const click = vi.fn();
    rerender(<ProjectPill name="Finance" onClick={click} />);
    const button = container.querySelector<HTMLButtonElement>("button.project-pill")!;
    expect(button.type).toBe("button");
    fireEvent.click(button);
    expect(click).toHaveBeenCalledTimes(1);
  });
  it("renders the identical pill markup in the Board and the Threads tab for the same project", () => {
    const project = { id: "p", name: "Finance", color: "#3b82f6" };
    const board = render(<BoardTab board={{ in_progress: [], done: [], recurring: [], next: [{ id: "thread:a", title: "T", section: "next", kind: "task", updated: "1d", project }] }} />);
    const fromBoard = board.container.querySelector(".project-pill")!.outerHTML;
    cleanup();
    const threads = render(<SubThreads threads={[{ id: "a", title: "T", project: "p", status: "running", updated: 1 }]} projects={[project]} onOpenThread={vi.fn()} />);
    const fromThreads = threads.container.querySelector(".project-pill")!.outerHTML;
    expect(fromBoard).toBe(fromThreads);
    expect(fromBoard).toContain("Finance");
  });
});
