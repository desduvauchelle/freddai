export type ManagerSection = "in_progress" | "next" | "done";
export type ItemKind = "task" | "bug" | "security" | "followup";
export type Severity = "low" | "medium" | "high";

export interface ManagerItem {
  id: string;
  title: string;
  section: ManagerSection;
  kind: ItemKind;
  /** The description, note or state sentence; cards show it on demand. */
  detail?: string;
  /** Short state for the status chip when the section name is not precise enough ("Starting", "Waiting", "Checking result"). */
  statusLabel?: string;
  /** e.g. "Thread: Fix login redirect" */
  source?: string;
  /** Display label, e.g. "2h ago". */
  updated: string;
  severity?: Severity;
  /** Thread this item came from; lets the host app open it on tap. */
  threadId?: string;
  /** True only while an agent is actually working on it (linked thread starting/running). */
  live?: boolean;
  /** True for a done to-do that Master Chief verified and accepted itself (not confirmed by the owner). */
  checkedByChief?: boolean;
  /** Set on the Master Chief board so each row can show which project it belongs to. */
  project?: ProjectRef;
}
export interface ProjectRef { id: string; name: string; color?: string }

export interface RecurringItem {
  id: string;
  title: string;
  /** e.g. "Every Monday 9:00" */
  cadence: string;
  /** e.g. "in 2 days" */
  next: string;
  /** e.g. "Last run: 0 issues" */
  lastResult?: string;
  status: "ok" | "attention" | "paused";
  project?: ProjectRef;
}

export interface WatchItem {
  id: string;
  title: string;
  kind: "bug" | "security" | "followup" | "metric";
  severity?: Severity;
  detail: string;
  age: string;
}

export interface ManagerChatMessage {
  id: string;
  from: "manager" | "user";
  text: string;
  time: string;
}

export interface ManagerBoard {
  project: { name: string; color: string };
  /** The manager's one-line status. */
  summary: string;
  /** "Bugs & security" or "Pipeline" */
  watchLabel: string;
  items: ManagerItem[];
  recurring: RecurringItem[];
  watch: WatchItem[];
  chat: ManagerChatMessage[];
}
