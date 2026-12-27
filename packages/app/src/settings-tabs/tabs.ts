/** The Settings tabs, in one order with one set of names for the Mac and the companion. A tab with nothing to show on a device is left out there. */
export const SETTINGS_TABS = [
  { id: "agents", label: "Agents and models" },
  { id: "general", label: "General" },
  { id: "voice", label: "Voice" },
  { id: "notifications", label: "Notifications" },
  { id: "connections", label: "Connections" },
  { id: "appearance", label: "Appearance" },
  { id: "advanced", label: "Advanced" },
] as const;
export type SettingsTabId = typeof SETTINGS_TABS[number]["id"];
