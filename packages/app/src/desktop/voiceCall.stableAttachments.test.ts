import { expect, it } from "vitest";
import { stableAttachmentViews, type CallAttachmentView } from "./voiceCall";

const entry = (name: string, extra: Record<string, unknown> = {}) =>
  ({ path: `/tmp/${name}.png`, name: `${name}.png`, mime: "image/png", bytes: 10, state: "uploading" as const, attempt: 0, ...extra });

it("keeps one shared empty array", () => {
  const first = stableAttachmentViews([], []);
  expect(stableAttachmentViews(first, [])).toBe(first);
  expect(stableAttachmentViews([{ ...entry("a") }] as CallAttachmentView[], [])).toBe(first);
});

it("keeps identity while the data is unchanged, and changes it when an attachment is added or its state/progress changes", () => {
  const a = entry("a", { progress: 10 });
  const one = stableAttachmentViews([], [a]);
  expect(one).toEqual([{ path: "/tmp/a.png", name: "a.png", mime: "image/png", bytes: 10, state: "uploading", progress: 10, error: undefined }]);
  expect(stableAttachmentViews(one, [a])).toBe(one);
  expect(stableAttachmentViews(one, [{ ...a }])).toBe(one);
  const progressed = stableAttachmentViews(one, [{ ...a, progress: 60 }]);
  expect(progressed).not.toBe(one);
  expect(progressed[0].progress).toBe(60);
  const ready = stableAttachmentViews(progressed, [{ ...a, progress: 60, state: "ready" }]);
  expect(ready).not.toBe(progressed);
  expect(ready[0].state).toBe("ready");
  const two = stableAttachmentViews(ready, [{ ...a, progress: 60, state: "ready" }, entry("b")]);
  expect(two).not.toBe(ready);
  expect(two).toHaveLength(2);
});
