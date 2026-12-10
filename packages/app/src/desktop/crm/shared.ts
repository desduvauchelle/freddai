import { CheckSquare, FileText, Mail, MailOpen, Phone, Calendar, CalendarDays, type LucideIcon } from "lucide-react";
import type { Activity, HistoryKind } from "./types";

export const kindIcon: Record<HistoryKind, LucideIcon> = {
  note: FileText, task: CheckSquare, call: Phone, meeting: Calendar, email: Mail, gmail: MailOpen, gcal: CalendarDays,
};

/** Open (not completed) tasks, soonest due first; undated last. */
export function openTasks(activities: Activity[]) {
  return activities.filter(a => a.kind === "task" && a.completedAt == null)
    .sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity));
}

export const fullName = (c: { firstName: string; lastName: string }) => `${c.firstName} ${c.lastName}`.trim();
