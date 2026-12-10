/** Wire types for the CRM host commands. All timestamps are unix epoch milliseconds. */
export interface Contact {
  id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string | null;
  company: string | null;
  jobTitle: string | null;
  linkedin: string | null;
  location: string | null;
  source: string | null;
  owner: string | null;
  tags: string[];
  notes: string | null;
  doNotContact: boolean;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
}

export type ActivityKind = "note" | "task" | "call" | "meeting" | "email";
export type Direction = "sent" | "received";

export interface Activity {
  id: string;
  contactId: string;
  kind: ActivityKind;
  title: string | null;
  body: string | null;
  at: number;
  dueAt: number | null;
  completedAt: number | null;
  durationMin: number | null;
  attendees: string[];
  important: boolean;
  direction: Direction | null;
  createdBy: "user" | "agent";
  createdAt: number;
  updatedAt: number;
}

export interface ContactListItem {
  contact: Contact;
  nextTask: Activity | null;
  lastActivity: Activity | null;
  openTaskCount: number;
}

/** Fields accepted by crm_save_contact. Only keys present are changed; null clears. */
export type ContactInput = Partial<Omit<Contact, "createdAt" | "updatedAt" | "archivedAt">>;

export interface NewActivity {
  contactId: string;
  kind: ActivityKind;
  title?: string | null;
  body?: string | null;
  at?: number;
  dueAt?: number | null;
  durationMin?: number | null;
  attendees?: string[];
  important?: boolean;
  direction?: Direction;
}

export interface ActivityPatch {
  title?: string | null;
  body?: string | null;
  at?: number;
  dueAt?: number | null;
  completedAt?: number | null;
  durationMin?: number | null;
  attendees?: string[];
  important?: boolean;
}

export interface Address { name: string; email: string }

export interface GmailEmail {
  id: string;
  threadId: string;
  account: string;
  subject: string;
  from: Address;
  to: Address[];
  cc: Address[];
  date: number;
  snippet: string;
  hasAttachments: boolean;
  direction: Direction;
}

export interface GcalAttendee { email: string; name?: string | null; responseStatus?: string | null }

export interface GcalMeeting {
  id: string;
  account: string;
  title: string;
  start: number;
  end: number;
  allDay: boolean;
  attendees: GcalAttendee[];
  organizer?: string | null;
  location?: string | null;
  description?: string | null;
  htmlLink?: string | null;
  hangoutLink?: string | null;
}

export interface HistoryError { account: string; service: "gmail" | "calendar"; message: string }

export interface ContactHistory {
  connected: boolean;
  accounts: { email: string; services: string[] }[];
  emails: GmailEmail[];
  meetings: GcalMeeting[];
  errors: HistoryError[];
}

export interface GmailMessage {
  id: string;
  threadId: string;
  subject: string;
  from: string;
  to: string;
  cc: string;
  date: number;
  body: string;
  htmlLink: string | null;
}

/** Timeline entry: a local activity row, or a Google email / calendar event merged in client-side. */
export type HistoryEntry =
  | { kind: ActivityKind; id: string; at: number; activity: Activity }
  | { kind: "gmail"; id: string; at: number; email: GmailEmail }
  | { kind: "gcal"; id: string; at: number; meeting: GcalMeeting };

export type HistoryKind = HistoryEntry["kind"];
