import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TitlebarNeedsYou } from "./TitlebarNeedsYou";

afterEach(cleanup);

describe("TitlebarNeedsYou", () => {
  it("shows a badge with the count when something needs the user", () => {
    render(<TitlebarNeedsYou name="Master Chief" status={{ needs_you: 7, running: 0, done_today: 5 }} onOpen={() => {}} />);
    expect(screen.getByRole("button", { name: "Master Chief: 7 need you" })).toBeTruthy();
    expect(screen.getByTestId("needs-you-badge").textContent).toBe("7");
  });
  it("caps the badge at 9+", () => {
    render(<TitlebarNeedsYou name="Master Chief" status={{ needs_you: 12, running: 1, done_today: 0 }} onOpen={() => {}} />);
    expect(screen.getByTestId("needs-you-badge").textContent).toBe("9+");
  });
  it("hides the badge at zero", () => {
    render(<TitlebarNeedsYou name="Master Chief" status={{ needs_you: 0, running: 2, done_today: 1 }} onOpen={() => {}} />);
    expect(screen.getByRole("button", { name: "Master Chief: nothing needs you" })).toBeTruthy();
    expect(screen.queryByTestId("needs-you-badge")).toBeNull();
  });
  it("calls onOpen on click", () => {
    const onOpen = vi.fn();
    render(<TitlebarNeedsYou name="Master Chief" status={{ needs_you: 1, running: 0, done_today: 0 }} onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button"));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
