import { expect, it } from "vitest";
import { resolveHomeLaunch } from "./home-launch";
import { empty, type Database } from "./types";

const acct = (id: string) => ({ id, name: id, provider: "claude" }) as unknown as Database["accounts"][number];
const proj = (over: Partial<Database["projects"][number]> = {}) => ({ id: "p", name: "P", path: "/p", color: "#fff", policy: "inherit", account: null, last: null, ...over }) as Database["projects"][number];
const db = (over: Partial<Database> = {}): Database => ({ ...empty, accounts: [acct("proj"), acct("global")], projects: [proj()], preferences: { ...empty.preferences, new_thread_policy: "project", last: "global" }, ...over });

it("uses the project's own default agent when it has one", () => {
  const plan = resolveHomeLaunch(db({ projects: [proj({ policy: "fixed", account: "proj" })] }), "p", "default" as never);
  expect(plan.ok && plan.account).toBe("proj");
});

const noFixed = { projects: [proj({ policy: "fixed", account: null })] };
const plan = (over: Partial<Database>) => resolveHomeLaunch(db({ ...noFixed, ...over }), "p", "default" as never);

it("uses the last selected agent when the project names none", () => {
  const p = plan({ accounts: [acct("proj"), acct("global"), acct("other")], preferences: { ...empty.preferences, last_selected: "other", last: "global" } });
  expect(p.ok && p.account).toBe("other");
});

it("then the last used agent when nothing is selected", () => {
  const p = plan({ accounts: [acct("proj"), acct("global")], preferences: { ...empty.preferences, last_selected: null, last: "global" } });
  expect(p.ok && p.account).toBe("global");
});

it("then the first account when nothing was ever used", () => {
  const p = plan({ accounts: [acct("proj"), acct("global")], preferences: { ...empty.preferences } });
  expect(p.ok && p.account).toBe("proj");
});

it("fails with a reason when there is no agent at all", () => {
  const p = plan({ accounts: [], preferences: { ...empty.preferences } });
  expect(p.ok).toBe(false);
});

it("uses the selected model and effort for the resolved account only", () => {
  const selections = { global: { model: "sonnet", effort: "high" }, proj: { model: "opus", effort: "max" } };
  expect(resolveHomeLaunch(db(), "p", "ask", selections)).toMatchObject({ model: "sonnet", effort: "high" });
  expect(resolveHomeLaunch(db({ projects: [proj({ policy: "fixed", account: "proj" })] }), "p", "ask", selections)).toMatchObject({ model: "opus", effort: "max", label: "Claude · proj · opus · max" });
  expect(resolveHomeLaunch(db(), "p", "ask", { global: { model: "", effort: "default" } })).toMatchObject({ model: null, effort: null });
});

it("uses the dashboard account and its model across project overrides, and falls back if removed", () => {
  const state = db({ projects: [proj({ policy: "fixed", account: "proj" })] });
  const selections = { global: { model: "sonnet", effort: "high" }, proj: { model: "opus", effort: "max" } };
  expect(resolveHomeLaunch(state, "p", "ask", selections, "global")).toMatchObject({ account: "global", model: "sonnet", effort: "high" });
  expect(resolveHomeLaunch(state, "p", "ask", selections, "removed")).toMatchObject({ account: "proj", model: "opus" });
  expect(resolveHomeLaunch(state, "p", "ask", selections, "")).toMatchObject({ account: "proj", model: "opus" });
});
