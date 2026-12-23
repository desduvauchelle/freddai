/**
 * Plain-language help for every step type, shown in the hover card of the bucket editor ("Add step" chips and step rows).
 * One entry per StepKind: adding a kind to StepKind without an entry here is a TypeScript error.
 * Every claim below is backed by code (crates/core/src/scout_auto.rs, scout_mail.rs, scout_notes.rs, rules/run-bucket.ts,
 * triage-prompt.ts, buckets/ActivationStrip.tsx). Keep it that way: no guessing, no em dashes, simple sentences.
 */
import type { StepKind } from "../types";

export interface StepInfo {
  /** What the step does. */
  what: string;
  /** Where the result goes and where the user can see it afterwards. */
  where: string;
  /** What to know before using it: settings, approval, outsiders, undo. */
  note?: string;
}

/** Shown on the "Use a skill" step and on the bucket Status card. */
export const SKILL_SAFEGUARD = "A skill can read and prepare, but anything it sends or changes outside Freddai waits for your OK.";

export const STEP_INFO: Record<StepKind, StepInfo> = {
  read_thread: {
    what: "Fetches the whole email thread of the matched email, not only the newest message, and keeps it as context for the steps after it.",
    where: "You see it in the run log as \"Read the thread\" with the number of messages. Later steps in the same run use it.",
    note: "Only works for Gmail accounts connected through a mail service. It reads only, so there is nothing to undo. If the fetch fails, the run shows the failure.",
  },
  match_issue: {
    what: "Attaches the email to an open issue of this bucket, or opens a new one. It matches on the same thread, or the same sender and the same subject. No model is used.",
    where: "You see it in the run log as \"Joined issue\" or \"Opened issue\", with the issue title and how many emails it holds.",
    note: "Works for any source. Undo detaches the email from the issue.",
  },
  label: {
    what: "Adds a Gmail label to every message in the thread. The label is created in Gmail if it does not exist yet.",
    where: "You see it in Gmail on that thread, and in the item's timeline as \"Labelled ... by\" the bucket.",
    note: "Needs a label name set on the step. In Baby monitor you approve it first. Undo removes the label.",
  },
  draft_reply: {
    what: "Writes a reply and saves it as a Gmail draft to the sender. It is never sent.",
    where: "You see it in your Gmail drafts and in the item's draft box, where you can edit it.",
    note: "The step needs reply text: that exact text is the body of the draft. Undo deletes the draft.",
  },
  form_draft: {
    what: "For a contact-form email from your website: reads the form, picks the case it names from a catalogue you wrote, and saves one plain-text Gmail reply draft to the person who filled it in, with that case's teaching-notes PDF attached when they teach. It is never sent.",
    where: "You see it in your Gmail drafts, in the original thread, and in the item's timeline.",
    note: "Needs a skill folder with a form-draft.json (the catalogue, the email template and the PDFs' checksums). Anything unclear, or a mismatch of the addresses, is held for you and no draft is made. An earlier reply or draft to the same person means no second draft. Undo deletes the draft.",
  },
  send: {
    what: "Replies to the sender of the matched email. The text is the one written on the step. If that is empty, it uses the text of the nearest Draft a reply step above it.",
    where: "The reply leaves your mail account. The run log shows the recipient and the text.",
    note: "Sending always waits for your OK, even in Automatic. It cannot be undone. Needs reply text or a Draft a reply step above. Not available for a Gmail account that Scout reads through an agent.",
  },
  file_ticket: {
    what: "Meant to file a ticket in Linear.",
    where: "Scout does not run it. It only shows as a line in the item's Step log.",
    note: "It has no Scout tool, so Baby monitor and Automatic cannot run it.",
  },
  archive: {
    what: "Takes the thread's messages out of your Gmail inbox. They stay in All Mail.",
    where: "You see it in Gmail, and in the item's timeline as \"Archived by\" the bucket.",
    note: "In Baby monitor you approve it first. Undo puts the messages back in the inbox.",
  },
  delete: {
    what: "Moves the thread's messages to your Gmail Trash. This is not a permanent delete: Gmail empties Trash after 30 days.",
    where: "You see it in Gmail's Trash, and in the item's timeline as \"Moved to Trash by\" the bucket.",
    note: "In Baby monitor you approve it first. Undo takes the messages out of Trash again. Gmail accounts connected through Services can undo it; other accounts cannot.",
  },
  forward: {
    what: "Forwards the matched email to the addresses you type on the step. An optional note is added above the forwarded mail.",
    where: "The email leaves your mail account to those addresses. The run log shows them.",
    note: "Forwarding always waits for your OK, even in Automatic. It cannot be undone. The addresses are never taken from the email. Not available for a Gmail account that Scout reads through an agent.",
  },
  notify: {
    what: "Sends you a Freddai notification with the sender and the subject of the matched email.",
    where: "The notification shows in Freddai. The run log shows \"Notified you\".",
    note: "Works for any source. A notification cannot be taken back, so there is nothing to undo.",
  },
  add_crm: {
    what: "Meant to add the sender to Lucy CRM.",
    where: "Scout does not run it. It only shows as a line in the item's Step log.",
    note: "It has no Scout tool, so Baby monitor and Automatic cannot run it.",
  },
  snooze: {
    what: "Takes the item out of Need you until the time you choose: later today, tomorrow morning, next week, or a specific date and time.",
    where: "The item comes back to Need you at that time with a \"Back from snooze\" badge. The run log shows when it was snoozed until.",
    note: "Scout only: the email stays in your Gmail inbox. Works for any source. Undo brings the item back at once.",
  },
  log: {
    what: "Adds a line about this item to the run's step log.",
    where: "Open the item in the Inflow, then look under \"What Scout did\" for the Step log. Nothing goes to Gmail or to a file.",
    note: "Nothing is sent or changed. Run now skips it.",
  },
  use_skill: {
    what: "Gives the agent a set of instructions and files that belong to this bucket only, for example tone or price lists.",
    where: "They are kept in the scout-skills folder of the app data, one folder per bucket. Open them with the Skill button on the step.",
    note: "Needs a skill chosen on the step, or the triage run stops with an error. Nothing is sent. " + SKILL_SAFEGUARD,
  },
  custom: {
    what: "A free-form step.",
    where: "Scout does not run it. It only shows as a line in the item's Step log.",
    note: "It has no Scout tool, so Baby monitor and Automatic cannot run it.",
  },
  unsubscribe: {
    what: "Follows the sender's unsubscribe link or address from the email headers.",
    where: "You see the result in the item's timeline as \"Unsubscribed\" with the method used.",
    note: "Cannot be undone. Fails if the email has no unsubscribe header. In Baby monitor you approve it first. Only works for Gmail accounts connected through Services.",
  },
  create_task: {
    what: "Turns the item into a task.",
    where: "The item itself changes: it becomes a to-do in the Focus lane. It shows in the task lists in Overview, with \"Turned into a task by\" the bucket in its timeline.",
    note: "Nothing is sent. In Baby monitor you approve it first. Undo does not reverse it.",
  },
  feed: {
    what: "Writes a short summary of the email and adds it to your Feed, a scrollable timeline you can skim without opening your inbox.",
    where: "On the Feed page. Click a post there to open the full email.",
    note: "Pair it with an Archive step so these emails skip your inbox. The \"What to highlight\" text tells the summary what to pick out. A failed summary still shows in the Feed with its error.",
  },
  update_note: {
    what: "Keeps one running note up to date from the mail this bucket catches. The agent rewrites the whole note using your instructions.",
    where: "In a Scout note under the step's workspace, or the bucket's workspace if none is set. It shows as a row in that workspace on the Overview.",
    note: "Needs instructions on the step. Every change keeps history, and undo restores the previous text. In Baby monitor you approve it first.",
  },
};
