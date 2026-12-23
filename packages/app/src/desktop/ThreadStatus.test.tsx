// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Dot } from "./ThreadStatus";

afterEach(cleanup);

describe("Dot", () => {
  it.each([
    ["running", "state-In-progress", "Running"],
    ["queued", "state-In-progress", "Queued"],
    ["unread", "state-Unread", "Unread reply"],
    ["waiting", "state-Needs-you", "Waiting for answer"],
    ["failed", "state-Failed", "Failed"],
  ])("%s shows a labelled dot", (status, cls, label) => {
    render(<Dot status={status} />);
    expect(screen.getByRole("img", { name: label }).className).toContain(cls);
  });
  it.each(["done", "archived", "backlog"])("%s is an invisible, announced-to-nobody spacer", status => {
    const { container } = render(<Dot status={status} />);
    const el = container.querySelector(".state-dot")!;
    expect(screen.queryByRole("img")).toBeNull();
    expect(el.getAttribute("aria-hidden")).toBe("true");
    expect(el.hasAttribute("title")).toBe(false);
  });
});
