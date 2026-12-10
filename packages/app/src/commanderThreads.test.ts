import { describe, expect, it } from "vitest";
import { delegatedOwner, delegatedThreadsOf } from "./commanderThreads";

const projects = [
  { id: "cmd", kind: "commander" }, { id: "p1" }, { id: "p2" },
  { id: "mgr1", kind: "manager", manages: "p1" },
];
const sessions = [
  { id: "cmd-main", project: "cmd" },
  { id: "mgr-main", project: "mgr1" },
  { id: "d-cmd", project: "p2", origin: { kind: "commander", thread: "cmd-main" } },
  { id: "d-mgr", project: "p1", origin: { kind: "commander", thread: "mgr-main" } },
  { id: "d-orphan-p1", project: "p1", origin: { kind: "commander", thread: "gone" } },
  { id: "d-orphan-p2", project: "p2", origin: { kind: "commander", thread: null } },
  { id: "plain", project: "p1" },
];

describe("delegatedThreadsOf", () => {
  it("gives Master Chief only the threads started from its own threads (plus orphans of unmanaged projects)", () => {
    expect(delegatedThreadsOf(sessions, projects, "cmd").map(t => t.id)).toEqual(["cmd-main", "d-cmd", "d-orphan-p2"]);
  });
  it("gives a manager only the threads started from its thread (plus orphans in its managed project)", () => {
    expect(delegatedThreadsOf(sessions, projects, "mgr1").map(t => t.id)).toEqual(["mgr-main", "d-mgr", "d-orphan-p1"]);
  });
  it("never lists ordinary threads and returns nothing without a chief", () => {
    expect(delegatedThreadsOf(sessions, projects, "cmd").some(t => t.id === "plain")).toBe(false);
    expect(delegatedThreadsOf(sessions, projects, undefined)).toEqual([]);
  });
  it("owner is undefined for non-delegated sessions", () => {
    expect(delegatedOwner(sessions[6], sessions, projects)).toBeUndefined();
  });
});
