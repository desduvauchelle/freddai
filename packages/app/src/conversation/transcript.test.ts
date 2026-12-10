import { describe, expect, it } from "vitest";
import { groupTranscript, placeBackgroundTasks } from "./transcript";

const launch = { id: "m1", role: "tool", text: JSON.stringify({ type: "tool_use", id: "tu1", name: "Agent" }) };
const items = groupTranscript([{ id: "u", role: "user", text: "Hi" }, launch]);

describe("placeBackgroundTasks", () => {
  it("drops a finished task whose launch is not in the loaded messages", () => {
    const r = placeBackgroundTasks(items, [{ id: "a", tool_use_id: "missing", description: "d", status: "completed" }]);
    expect(r.unplaced).toEqual([]);
    expect(r.placed.size).toBe(0);
  });
  it("keeps a running task with an unloaded launch in unplaced", () => {
    const task = { id: "a", tool_use_id: "missing", description: "d", status: "running" };
    expect(placeBackgroundTasks(items, [task]).unplaced).toEqual([task]);
  });
  it("keeps a task without tool_use_id in unplaced", () => {
    const task = { id: "a", description: "d", status: "stopped" };
    expect(placeBackgroundTasks(items, [task, { id: "b", tool_use_id: "tu1", description: "d", status: "completed" }]).unplaced).toEqual([task]);
  });
  it("places a task under the tools item that launched it", () => {
    const task = { id: "a", tool_use_id: "tu1", description: "d", status: "completed" };
    const r = placeBackgroundTasks(items, [task]);
    expect(r.placed.get("m1")).toEqual([task]);
    expect(r.unplaced).toEqual([]);
  });
});
