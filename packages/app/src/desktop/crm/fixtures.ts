/** Test-only fixtures matching the host contract. Not imported by production code. */
import type { Activity, Contact, ContactHistory, ContactListItem } from "./types";

const DAY = 86_400_000;
const ago = (d: number) => Date.now() - d * DAY;

export const maya: Contact = {
  id: "c1", firstName: "Maya", lastName: "Lindqvist", email: "maya@nordic.example", phone: "+46 8 555 0142", company: "Nordic Business School",
  jobTitle: "Head of L&D", linkedin: null, location: "Stockholm", source: "Conference", owner: "Denis", tags: ["Pilot"], notes: null,
  doNotContact: false, createdAt: ago(90), updatedAt: ago(1), archivedAt: null,
};
export const tom: Contact = {
  id: "c2", firstName: "Tom", lastName: "Okafor", email: null, phone: null, company: null, jobTitle: null, linkedin: null, location: null,
  source: "Referral", owner: null, tags: [], notes: null, doNotContact: false, createdAt: ago(30), updatedAt: ago(30), archivedAt: null,
};

export const activity = (over: Partial<Activity> & Pick<Activity, "id" | "kind">): Activity => ({
  contactId: "c1", title: null, body: null, at: ago(5), dueAt: null, completedAt: null, durationMin: null, attendees: [], important: false,
  direction: null, createdBy: "user", createdAt: ago(5), updatedAt: ago(5), ...over,
});

export const openTask = activity({ id: "a-task", kind: "task", title: "Send revised proposal", dueAt: ago(2) });
export const doneTask = activity({ id: "a-done", kind: "task", title: "Share demo link", completedAt: ago(8), at: ago(10) });
export const noteActivity = activity({ id: "a-note", kind: "note", body: "Budget sits with the dean.", at: ago(3) });
export const callActivity = activity({ id: "a-call", kind: "call", title: "Timing call", body: "Pilot in March.", durationMin: 15, at: ago(6) });
export const mayaActivities: Activity[] = [openTask, noteActivity, callActivity, doneTask];

export const listItems: ContactListItem[] = [
  { contact: maya, nextTask: openTask, lastActivity: noteActivity, openTaskCount: 1 },
  { contact: tom, nextTask: null, lastActivity: null, openTaskCount: 0 },
];

export const history: ContactHistory = {
  connected: true,
  accounts: [{ email: "me@example.com", services: ["gmail", "calendar"] }],
  emails: [{
    id: "g1", threadId: "t1", account: "me@example.com", subject: "Pilot dates in March?", from: { name: "Maya Lindqvist", email: "maya@nordic.example" },
    to: [{ name: "Denis", email: "me@example.com" }], cc: [], date: ago(4), snippet: "Do you have a view on dates?", hasAttachments: false, direction: "received",
  }],
  meetings: [{
    id: "m1", account: "me@example.com", title: "Faculty workshop", start: ago(20), end: ago(20) + 90 * 60000, allDay: false,
    attendees: [{ email: "maya@nordic.example", name: "Maya" }], htmlLink: "https://calendar.example/m1",
  }],
  errors: [],
};
