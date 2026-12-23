import { describe, expect, it } from "vitest";
import { emailMeta, headerLines } from "./header";
import { NOW, source, testItems, workspace } from "./test-items";
import type { ItemType } from "../types";

const lines = (t: ItemType) => headerLines(testItems[t], source, workspace, NOW);
const val = (t: ItemType, label: string) => lines(t).line2.find(f => f.label === label)?.value;
const ids = (t: ItemType) => lines(t).actions.map(a => a.id);

describe("headerLines", () => {
  it("email: from, account, cc, thread count, attachments", () => {
    expect(val("email", "From")).toBe("Steven Hyde");
    expect(val("email", "To account")).toBe("owner@livecase.example");
    expect(val("email", "Cc")).toBe("billing@hydeparent.org");
    expect(val("email", "Thread")).toBe("3 messages");
    expect(val("email", "Attachments")).toBe("1 attachment");
    expect(lines("email").actions.map(a => a.label)).toEqual(["Reply", "Open in Gmail", "Archive"]);
    expect(lines("email").actions[0]!.primary).toBe(true);
  });
  it("email_draft: from account, to, waits for your OK", () => {
    expect(val("email_draft", "From")).toBe("owner@livecase.example");
    expect(val("email_draft", "To")).toBe("steven@hydeparent.org");
    expect(val("email_draft", "Status")).toBe("Waits for your OK");
    expect(ids("email_draft")).toEqual(["approve_send", "edit_draft", "discard"]);
  });
  it("slack: channel, sender, replies", () => {
    expect(val("slack", "Where")).toBe("Recursive Solutions · #support");
    expect(val("slack", "From")).toBe("Maya Chen");
    expect(val("slack", "Thread")).toBe("1 reply");
    expect(ids("slack")).toEqual(["reply", "open_external"]);
  });
  it("event: time range, Meet link, RSVP counts, organizer, Join first", () => {
    expect(val("event", "When")).toMatch(/2:00 PM to 2:45 PM/);
    expect(val("event", "Link")).toBe("Google Meet");
    expect(val("event", "Attendees")).toBe("3 (1 yes, 1 maybe)");
    expect(val("event", "Organizer")).toBe("Denis Duvauchelle");
    expect(ids("event")).toEqual(["join", "accept", "decline", "booking_link"]);
  });
  it("meeting: length, attendees, account, notes", () => {
    expect(val("meeting", "Length")).toBe("45 min");
    expect(val("meeting", "Attendees")).toBe("Luc, Priya Nair");
    expect(val("meeting", "Account")).toBe("Google Meet · LiveCase");
    expect(val("meeting", "Notes")).toBe("notes");
    expect(ids("meeting")).toEqual(["open_notes", "send_followup", "make_tasks"]);
  });
  it("todo: due, origin, status", () => {
    expect(val("todo", "Due")).toMatch(/Nov 18/);
    expect(val("todo", "From")).toBe("voice note");
    expect(val("todo", "Status")).toBe("Needs review");
    expect(ids("todo")).toEqual(["mark_done", "snooze", "delegate"]);
  });
  it("code: repo, PR checks, ticket, customers", () => {
    expect(val("code", "Repo")).toBe("livecase/app · fix/csv-tz");
    expect(val("code", "PR")).toBe("#318 · checks passing");
    expect(val("code", "Ticket")).toBe("LC-412");
    expect(val("code", "Customers")).toBe("6 affected");
    expect(ids("code")).toEqual(["review_pr", "open_external"]);
  });
  it("note: edited, origin, length", () => {
    expect(val("note", "Edited")).toBe("5h ago");
    expect(val("note", "From")).toBe("voice note");
    expect(val("note", "Length")).toBe("2 min");
    expect(ids("note")).toEqual(["make_tasks"]);
  });
  it("contact: company, email, CRM stage", () => {
    expect(val("contact", "Company")).toBe("Nair Legal");
    expect(val("contact", "CRM stage")).toBe("Qualified");
    expect(lines("contact").actions[0]!.label).toBe("Open in Lucy");
  });
  it("notification: app, time, link", () => {
    expect(val("notification", "App")).toBe("GitHub");
    expect(val("notification", "Time")).toBe("2h ago");
    expect(val("notification", "Link")).toMatch(/github\.com/);
    expect(ids("notification")).toEqual(["open_external", "dismiss"]);
  });
});

describe("emailMeta", () => {
  it("one compact line: account, agent, message count only when the thread has several", () => {
    const e = testItems.email;
    expect(emailMeta(e, source, "LC")).toEqual(["owner@livecase.example", "LC", "3 messages"]);
    const single = { ...e, data: { ...(e.data as Extract<typeof e.data, { kind: "email" }>), thread: [] } };
    expect(emailMeta(single, source)).toEqual(["owner@livecase.example"]);
  });
});
