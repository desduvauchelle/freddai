import type { BackgroundTask, Message } from "../desktop/types";

export type TranscriptItem =
  | { kind: "message"; id: string; message: Message }
  | { kind: "tools"; id: string; messages: Message[] };

/** What older hosts appended each time a chief conversation was compacted automatically. */
export const ROUTINE_COMPACTION_NOTICE = "Conversation compacted automatically.";

// Group only adjacent tool records so conversation order stays intact.
export function groupTranscript(messages: readonly Message[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (const message of messages) {
    // Older hosts append this one-line login banner after each Claude spawn.
    // Skip it only in the display list, including when replaying saved history.
    if (message.role === "notice" && /^Billing · Claude Subscription · CLI login · .+$/.test(message.text)) continue;
    // Routine context housekeeping in a Master Chief or manager chat. Hosts no longer write this notice; the ones already
    // stored stay in the history but are not shown. A compaction that fails has its own notice and is shown.
    if (message.role === "notice" && message.text === ROUTINE_COMPACTION_NOTICE) continue;
    const previous = items.at(-1);
    if (message.role === "tool") {
      if (previous?.kind === "tools" && previous.messages[0].callback?.id === message.callback?.id) previous.messages.push(message);
      else items.push({ kind: "tools", id: message.id, messages: [message] });
    } else {
      items.push({ kind: "message", id: message.id, message });
    }
  }
  return items;
}

/** Match persisted task launch IDs to visible tool groups, including after reopening a thread. */
export function placeBackgroundTasks(items: readonly TranscriptItem[], tasks: readonly BackgroundTask[]) {
  if (!tasks.some(task => task.tool_use_id)) return { placed: new Map<string, BackgroundTask[]>(), unplaced: [...tasks] };
  const launches = new Map<string, string>();
  for (const item of items) {
    if (item.kind !== "tools") continue;
    for (const message of item.messages) {
      try {
        const call = JSON.parse(message.text);
        if (call?.type === "tool_use" && typeof call.id === "string") launches.set(call.id, item.id);
      } catch { /* Plain-text tool records have no launch ID. */ }
    }
  }
  const placed = new Map<string, BackgroundTask[]>();
  const unplaced: BackgroundTask[] = [];
  for (const task of tasks) {
    const anchor = task.tool_use_id ? launches.get(task.tool_use_id) : undefined;
    if (anchor) placed.set(anchor, [...(placed.get(anchor) ?? []), task]);
    // A launch missing from the loaded transcript (e.g. outside the mobile 60-message page window) is not "unplaced":
    // finished tasks are dropped and reappear under their turn once older history loads; running ones stay visible.
    else if (!task.tool_use_id || task.status === "running") unplaced.push(task);
  }
  return { placed, unplaced };
}
