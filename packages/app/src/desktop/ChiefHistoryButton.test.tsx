import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChiefHistoryButton } from "./ChiefHistoryButton";

afterEach(cleanup);

describe("ChiefHistoryButton (History shortcut)", () => {
  it("is a plain History button with no counter", () => {
    render(<ChiefHistoryButton name="Master Chief" onOpen={() => {}} />);
    expect(screen.getByRole("button", { name: "Master Chief history" })).toBeTruthy();
    expect(screen.queryByTestId("needs-you-badge")).toBeNull();
  });
  it("calls onOpen on click", () => {
    const onOpen = vi.fn();
    render(<ChiefHistoryButton name="Master Chief" onOpen={onOpen} />);
    fireEvent.click(screen.getByRole("button"));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
