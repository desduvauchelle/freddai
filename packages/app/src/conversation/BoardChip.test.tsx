import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MessageMarkdown } from "./MessageMarkdown";
import { ThreadLinksProvider } from "./ThreadLinksContext";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), isTauri: () => false }));
afterEach(cleanup);

it("renders a freddai://board link as a chip that opens the board", async () => {
  const onOpenBoard = vi.fn();
  render(<ThreadLinksProvider threads={[]} projects={[]} onOpen={vi.fn()} boards={[{ id: "p1", title: "Pipeline", status: "failed" }]} onOpenBoard={onOpenBoard}>
    <MessageMarkdown text="See [the board](freddai://board/p1)" />
  </ThreadLinksProvider>);
  await userEvent.click(await screen.findByRole("button", { name: /the board/ }));
  expect(onOpenBoard).toHaveBeenCalledWith("p1");
});

it("stays plain text when the host cannot open boards", async () => {
  render(<ThreadLinksProvider threads={[]} projects={[]} onOpen={vi.fn()}><MessageMarkdown text="See [the board](freddai://board/p1)" /></ThreadLinksProvider>);
  expect(await screen.findByText("the board")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

it("renders the legacy freddai://page/<id> link as the same chip, opening the same board id", async () => {
  const onOpenBoard = vi.fn();
  render(<ThreadLinksProvider threads={[]} projects={[]} onOpen={vi.fn()} boards={[{ id: "page_0123456789ab", title: "Pipeline", status: "ok" }]} onOpenBoard={onOpenBoard}>
    <MessageMarkdown text="See [old](freddai://page/page_0123456789ab) and [new](freddai://board/page_0123456789ab)" />
  </ThreadLinksProvider>);
  await userEvent.click(await screen.findByRole("button", { name: /old/ }));
  await userEvent.click(await screen.findByRole("button", { name: /new/ }));
  expect(onOpenBoard.mock.calls).toEqual([["page_0123456789ab"], ["page_0123456789ab"]]);
});
