import { expect, it } from "vitest";
import { SCOUT_WORKSPACE_ID, visibleProjects } from "./chiefProjects";

it("visibleProjects hides manager projects and Scout's internal workspace", () => {
  const projects = [{ id: "a" }, { id: "m", kind: "manager", manages: "a" }, { id: SCOUT_WORKSPACE_ID, dashboard_hidden: true }, { id: "mc", kind: "commander" }];
  expect(visibleProjects(projects).map(p => p.id)).toEqual(["a", "mc"]);
});
