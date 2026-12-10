import type { ScoutSourcesFile } from "./types";

const MOCK_NOW = Date.UTC(2026, 10, 15, 9, 0);

const MIN = 60_000;
const LUC_MAIL = "gmail:luc@recursive-solutions.com";
const LUC_CAL = "calendar:luc@recursive-solutions.com";
const DENIS_MAIL = "gmail:denis@recursive-solutions.com";
const DENIS_PERSONAL = "gmail:denis.duvauchelle@gmail.com";

/** Sample harness inventory for the Sources view (sample data and screenshots only). */
export const mockSources: ScoutSourcesFile = {
  version: 1,
  generated: MOCK_NOW - 20 * MIN,
  harnesses: [
    { account: "lc-codex", name: "LC", provider: "codex", color: "#10a37f", status: "discovered", discoveredAt: MOCK_NOW - 3_600_000, identities: [
      { id: LUC_MAIL, kind: "gmail", address: "luc@recursive-solutions.com", access: "read_write", via: "Gmail connector", scope: { mode: "manual", workspaces: ["recursive"] } },
      { id: LUC_CAL, kind: "calendar", address: "luc@recursive-solutions.com", label: "Work calendar", access: "read", via: "Google Calendar connector", scope: { mode: "auto", workspaces: [] } },
    ] },
    { account: "rs-codex", name: "RS", provider: "codex", color: "#10a37f", status: "discovered", discoveredAt: MOCK_NOW - 2 * 3_600_000, identities: [
      { id: DENIS_MAIL, kind: "gmail", address: "denis@recursive-solutions.com", access: "read", via: "Gmail MCP", scope: { mode: "auto", workspaces: [] },
        suggested: { workspaces: ["recursive"], reason: "sender domain matches" } },
      { id: DENIS_PERSONAL, kind: "gmail", address: "denis.duvauchelle@gmail.com", access: "read", via: "Gmail MCP", scope: { mode: "auto", workspaces: [] },
        suggested: { workspaces: ["personal"], reason: "personal mail provider" } },
    ] },
    { account: "lc-claude", name: "LC", provider: "claude", color: "#d97757", status: "asked", askedAt: MOCK_NOW - 3 * MIN, identities: [] },
    { account: "luc-claude", name: "Luc", provider: "claude", color: "#d97757", status: "no_access", notes: "No mail or calendar tools are configured for this agent.", identities: [] },
    { account: "gmail-antigravity", name: "Gmail", provider: "antigravity", color: "#4285f4", status: "unknown", identities: [] },
  ],
};
