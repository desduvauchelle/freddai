import type { TokenMaxingSettings, TokenMaxingStatus } from "./api";

/** Sample status for tests and the browser fixture: RS Luc has 24% left and resets in 1 hour, LC has 38% left and resets in 2 days. */
export const SAMPLE_NOW = 1_800_000_000;
export function sampleTokenMaxing(settings: Partial<TokenMaxingSettings> = {}, over: Partial<TokenMaxingStatus> = {}): TokenMaxingStatus {
  const s: TokenMaxingSettings = { enabled: false, paused: false, dryRun: true, accounts: ["lc", "luc"], hoursBeforeReset: 10, reservePercent: 5, maxTaskMinutes: 45, maxTaskPoints: 10, maxTasksPerWindow: 4, marks: ["t1", "t3", "t2"], ...settings };
  const next = { todo: "t1", title: "Port the save system", project: "sky", projectName: "The Sky Between Us", account: "luc", accountName: "RS Luc", resetAt: SAMPLE_NOW + 3_600, remaining: 24, budget: 19, resume: null };
  const idle = !s.enabled ? "Token Maxing is off." : s.paused ? "Paused." : null;
  return {
    settings: s,
    now: SAMPLE_NOW,
    plan: {
      accounts: [
        { account: "lc", name: "LC", eligible: false, code: "outside_window", reason: "Resets in 2 days; Token Maxing starts 10h before the reset.", remaining: 38, tightest: "All models", resetAt: SAMPLE_NOW + 172_800, resetsInS: 172_800, ageS: 20, budget: null },
        { account: "luc", name: "RS Luc", eligible: true, code: "ok", reason: "24% left, resets in 1h; 19 points can be used.", remaining: 24, tightest: "All models", resetAt: SAMPLE_NOW + 3_600, resetsInS: 3_600, ageS: 20, budget: 19 },
      ].filter(a => s.accounts.includes(a.account)),
      items: [
        { todo: "t1", title: "Port the save system", project: "sky", projectName: "The Sky Between Us", eligible: true, code: "ok", reason: "Ready.", thread: null },
        { todo: "t3", title: "Convert the dialogue tables", project: "sky", projectName: "The Sky Between Us", eligible: true, code: "ok", reason: "Ready.", thread: null },
        { todo: "t2", title: "Write importer tests", project: "lc", projectName: "LiveCase", eligible: false, code: "autonomy", reason: "Autonomy policy: this project is not among the projects that may start tasks on their own.", thread: null },
      ].filter(i => s.marks.includes(i.todo)),
      next: s.accounts.includes("luc") && s.marks.includes("t1") ? next : null,
      idle,
    },
    running: null,
    log: [{ at: SAMPLE_NOW - 120, event: "dry_run", text: "Dry run: would start \"Port the save system\" on RS Luc (24% left, resets in 1h)." }],
    accounts: [{ id: "lc", name: "LC", provider: "claude" }, { id: "luc", name: "RS Luc", provider: "claude" }, { id: "cx", name: "Codex RS", provider: "codex" }],
    projects: [{ id: "sky", name: "The Sky Between Us", color: "#4a8" }, { id: "lc", name: "LiveCase", color: "#48a" }],
    todos: [
      { id: "t1", title: "Port the save system", project: "sky", status: "open" },
      { id: "t3", title: "Convert the dialogue tables", project: "sky", status: "open" },
      { id: "t4", title: "Rename the scene folders", project: "sky", status: "open" },
      { id: "t2", title: "Write importer tests", project: "lc", status: "open" },
    ],
    ...over,
  };
}
