// Mounts the REAL Classic office (packages/app/src/office) with the sample projects from the reference screenshot.
// Rebuild: node ../esbuild... see build.sh (office bundle step).
import { createElement } from "../../../../packages/app/node_modules/react";
import { createRoot } from "../../../../packages/app/node_modules/react-dom/client";
import { Office } from "../../../../packages/app/src/office/index.ts";

const NOW = Date.now();
const P = (id: string, name: string, color: string): any => ({ id, name, path: `/p/${id}`, color, policy: "inherit", account: null, last: null });
const projects = [
  P("freddai", "freddai", "#b0763a"), P("tally", "tally-studio", "#4f8a73"), P("lcserver", "livecaseplus-server", "#2f3fa8"),
  P("rengine", "recursive-engine", "#6fa078"), P("rsales", "recursive-sales", "#a77fa3"), P("lcagent", "lc - agent", "#8f7de6"),
  P("lcskill", "livecase-skill-co-authoring", "#4a8c79"), P("personal", "personal agent home", "#9b7a68"), P("aijskills", "ai-juicing-skills", "#c0463b"),
  P("aij", "ai juicing", "#b3483f"), P("pf", "past father, future child", "#3f93b0"),
];
const th = (id: string, project: string, status: string): any => ({ id, title: `Thread ${id}`, project, account: "a", status, updated: NOW - 1000, provider_id: null, messages: [], pending: null, error: null });
const sessions = [th("1", "freddai", "running"), th("2", "freddai", "running"), th("3", "freddai", "running"), th("4", "freddai", "running")];
const schedules: any[] = [{ id: "s1", name: "Morning inbox triage", project: "", next_due: NOW + 3 * 3600e3, enabled: true }];

(window as any).FreddaiOffice = {
  mount(el: HTMLElement) {
    createRoot(el).render(createElement(Office as any, { variant: "mini", sessions, projects, schedules, projectNameUppercase: true, now: NOW, onOpenThread: () => {} }));
  },
};
