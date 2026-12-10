import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ConversationUsage } from "./ConversationUsage";

afterEach(cleanup);
const usage = { context_tokens: 250, context_window: 1000, input_tokens: null, cached_input_tokens: null };

it("renders a compact button beside the usage ring that calls the handler once", () => {
  const onCompact = vi.fn();
  const view = render(<ConversationUsage usage={usage} onCompact={onCompact}/>);
  fireEvent.click(screen.getByRole("button", { name: "Compact context" }));
  expect(onCompact).toHaveBeenCalledTimes(1);
  expect(view.container.querySelector(".conversation-usage-row > .conversation-usage")).toBeTruthy();
  expect(view.container.querySelector("summary button")).toBeNull();
});
it("disables the compact button when compactDisabled", () => {
  render(<ConversationUsage usage={usage} onCompact={() => {}} compactDisabled/>);
  expect((screen.getByRole("button", { name: "Compact context" }) as HTMLButtonElement).disabled).toBe(true);
});
it("renders no button or wrapper without onCompact", () => {
  const view = render(<ConversationUsage usage={usage}/>);
  expect(screen.queryByRole("button", { name: "Compact context" })).toBeNull();
  expect(view.container.querySelector(".conversation-usage-row")).toBeNull();
});
it("renders nothing without context data even with onCompact", () => {
  const view = render(<ConversationUsage usage={null} onCompact={() => {}}/>);
  expect(view.container.innerHTML).toBe("");
});
