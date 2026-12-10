import { expect, it } from "vitest";
import { scoutLaunchPayload } from "./scoutLaunch";

it("marks Scout launches with scout: true and no project", () => {
  const p = scoutLaunchPayload("acc", "hi", "bypass", "req-1");
  expect(p).toMatchObject({ project: null, scout: true, account: "acc", prompt: "hi", existing: null });
  expect(p.options).toMatchObject({ permission_mode: "bypass", request_id: "req-1", worktree: false });
});
