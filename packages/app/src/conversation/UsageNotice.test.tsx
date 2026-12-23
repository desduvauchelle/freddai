import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { UsageNotice } from "./UsageNotice";

const text = "Low usage: LC has 24% left with 20 points held for other work. Sent anyway.";
it("is one status line that blocks nothing and opens on tap", async () => {
  render(<UsageNotice text={text}/>);
  expect(screen.getByRole("status").textContent).toBe(text);
  const more = screen.getByRole("button", { name: text });
  expect(more.getAttribute("aria-expanded")).toBe("false");
  await userEvent.click(more);
  expect(more.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByRole("status").hasAttribute("data-open")).toBe(true);
});
it("is gone when the host has cleared the notice", () => {
  const { container, rerender } = render(<UsageNotice text={text}/>);
  rerender(<UsageNotice text={null}/>);
  expect(container.innerHTML).toBe("");
});
