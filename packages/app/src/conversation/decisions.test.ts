import { expect, it } from "vitest";
import { placeDecisions, type DecisionNote } from "./decisions";
import type { TranscriptItem } from "./transcript";
import type { Message } from "../desktop/types";

const item = (id: string, at: number): TranscriptItem => ({ kind: "message", id, message: { id, role: "assistant", text: id, at, attachments: [] } as unknown as Message });
const note = (id: string, at: number): DecisionNote => ({ id, at, status: "approved", summary: id });
const items = [item("a", 1000), item("b", 3000)];

it("drops notes older than the first loaded item (their history is not loaded)", () => {
  const { before, end } = placeDecisions(items, [note("old", 500), note("older", 1)]);
  expect(before.size).toBe(0);
  expect(end).toEqual([]);
});
it("places a note between two items before the later one", () => {
  const { before, end } = placeDecisions(items, [note("mid", 2000)]);
  expect(before.get("b")?.map(n => n.id)).toEqual(["mid"]);
  expect(end).toEqual([]);
});
it("sends a note after the last item to the end", () => {
  expect(placeDecisions(items, [note("late", 9000)]).end.map(n => n.id)).toEqual(["late"]);
});
it("with no items keeps every note at the end", () => {
  expect(placeDecisions([], [note("x", 5)]).end.map(n => n.id)).toEqual(["x"]);
});
