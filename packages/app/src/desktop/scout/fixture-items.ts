import { SRC, WS } from "./fixture-buckets";
import type { Attachment, Draft, Item, ItemData, ItemStatus, ItemType, Message, Person, Run, RunStep, StepStatus } from "./types";

const MIN = 60_000;
/** Start of the inflow window: Sun Nov 15, 11:40 PM. */
export const SINCE = new Date(2026, 10, 15, 23, 40).getTime();
/** Local time on a day relative to Nov 16 (d = -1 is Sunday). */
export const at = (d: number, h: number, m = 0) => new Date(2026, 10, 16 + d, h, m).getTime();

export const ACCOUNT: Record<string, string> = {
  [SRC.gmailLc]: "denis@livecase.example", [SRC.gmailRs]: "denis@recursive.example", [SRC.gmailPe]: "denis@personal.example", [SRC.gmailPa]: "pa@school.example",
  [SRC.gmailDev]: "dev@recursive.example", [SRC.slackLc]: "livecase.slack.com", [SRC.slackRs]: "recursive.slack.com", [SRC.meetLc]: "denis@livecase.example", [SRC.zoomRs]: "denis@recursive.example",
};
export const LABEL: Record<string, string> = {
  [SRC.gmailLc]: "Gmail · LiveCase", [SRC.gmailRs]: "Gmail · Recursive", [SRC.gmailPe]: "Gmail · Personal", [SRC.gmailPa]: "Gmail · Parent Association", [SRC.gmailDev]: "Gmail · Dev",
  [SRC.slackLc]: "Slack · LiveCase", [SRC.slackRs]: "Slack · Recursive", [SRC.meetLc]: "Google Meet · LiveCase", [SRC.zoomRs]: "Zoom · Recursive",
};
const ME: Person = { name: "Denis Duvauchelle", email: "denis@livecase.example" };
export const P = (name: string, email?: string, company?: string): Person => ({ name, email, company });
const msg = (id: string, from: Person, atMs: number, body: string, attachments?: Attachment[]): Message => ({ id, from, to: ["Denis"], at: atMs, body, attachments });
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.|\.$/g, "");

interface Seed extends Partial<Omit<Item, "data">> {
  id: string; sourceId: string; title: string; workspaceId: string; status: ItemStatus; receivedAt: number; body?: string; data?: ItemData;
}
const defaultType = (src: string): ItemType => (src.includes("slack") ? "slack" : src.includes("meet") || src.includes("zoom") ? "meeting" : "email");
function defaultData(s: Seed, type: ItemType): ItemData {
  const from = s.from ?? P("Unknown");
  const body = s.body ?? s.preview ?? s.title;
  const account = ACCOUNT[s.sourceId] ?? "";
  switch (type) {
    case "slack": return { kind: "slack", workspace: ACCOUNT[s.sourceId] ?? "Slack", channel: "#general", sender: from, at: s.receivedAt, text: body, replies: [] };
    case "meeting": return { kind: "meeting", start: s.receivedAt - 30 * MIN, end: s.receivedAt, attendees: [from, ME], account, summary: body };
    case "event": return { kind: "event", start: s.receivedAt + 24 * 60 * MIN, end: s.receivedAt + 25 * 60 * MIN, attendees: [from, ME], organizer: from, description: body };
    case "todo": return { kind: "todo", origin: "Voice note", done: false, description: body };
    case "code": return { kind: "code", repo: "livecase-app", report: body };
    case "note": return { kind: "note", editedAt: s.receivedAt, origin: "Voice note", body };
    case "contact": return { kind: "contact", company: from.company, email: from.email };
    case "notification": return { kind: "notification", app: "Discord", body };
    default: return { kind: "email", account, thread: [msg(`${s.id}-m1`, from, s.receivedAt, body)] };
  }
}
/** Builds an Item with defaults (focus lane, email data from `body`). */
export function item(s: Seed): Item {
  const { body: _body, ...rest } = s;
  const type = rest.type ?? defaultType(rest.sourceId);
  return { type, lane: "focus", followThrough: false, pinned: false, ...rest, data: s.data ?? defaultData(s, type) };
}

const step = (order: number, label: string, tool: string | undefined, status: StepStatus, atMs?: number, output?: string): RunStep => ({ order, label, tool, status, at: atMs, output });
export function doneRun(bucketId: string, start: number, steps: [string, string][], outcome: string): Run {
  return { bucketId, status: "done", startedAt: start, endedAt: start + steps.length * 20_000, outcome, steps: steps.map(([l, t], i) => step(i + 1, l, t, "done", start + (i + 1) * 20_000)) };
}

// ---------- Handled items (118 today, plus Support history) ----------

type Gen = { title: string; from: Person; body: string; steps: [string, string][]; outcome: string };

const NEWS = ["Stratechery · The AI bundle, revisited", "Lenny's Newsletter · How the best teams run reviews", "Morning Brew · Markets today", "TLDR · Daily tech digest", "Product Hunt · Top launches this week", "The Pragmatic Engineer · Scaling sync", "Canva · New templates for educators", "Notion · What's new in November", "Stripe · Your monthly digest", "Hacker Newsletter · Issue 712", "Vercel · Ship week recap", "Scholastic · Book fair kit tips"];
const RECEIPTS = ["Stripe receipt · $49.00", "Notion invoice · $96.00", "AWS invoice · $212.40", "Google Workspace · $144.00", "Figma · $45.00", "Linear · $80.00", "Vercel · $20.00", "Lucy hosting · $31.00", "Zoom · $15.99"];
const COLD = ["Quick call about lead generation?", "Partnership: AI for your course library", "Backlinks for livecase.example", "Following up on my last email", "10x your outbound with our SDRs", "Free audit of your onboarding", "Sponsored post opportunity", "Web design refresh, 20% off", "Circling back: webinar invite", "Your domain is expiring (not really)", "Can we feature you in our roundup?", "Offshore dev team, from $18/h"];
const SLACK = [["#support", "Can you check the Safari report before standup?"], ["#sales", "Denis, thoughts on the Boise State terms?"], ["#product", "@denis can you review the sync-engine PR today?"], ["#general", "Are we shipping Friday or Monday?"], ["#authors", "Authors asking about export formats, can you confirm?"], ["#marketing", "Can you approve the case study draft?"], ["#clients", "Mantle wants a quick call this week, ok?"], ["#ops", "Denis, do you want to keep the Notion seat?"]];
const CAL = ["Weekly sync · Tue 10:00", "Authors office hours · Wed 14:00", "Dentist · Thu 8:30", "Parent-teacher conference · Fri 16:00", "Roadmap review · Mon 15:00", "1:1 with Sam · Tue 11:30", "Book fair walkthrough · Thu 12:00", "Coffee with Lucy · Fri 9:00", "Board prep · Wed 17:30"];
const MEET = ["Sales sync with Boise State", "Authors office hours", "Roadmap check-in with Mantle Tax", "Weekly product sync", "Tucky design review", "Pilot kickoff with ASU"];
/** name, email, full title, body, outcome */
const SUPPORT: [string, string, string, string, string][] = [
  ["Anamika Sinha", "anamika.sinha@uni.example", "Anamika Sinha can't upload a case PDF", "Hi, the upload spinner never finishes when I add my case PDF (18 MB). Can you help?", "Replied with upload steps · LC-409"],
  ["Mark Frickel", "mark.frickel@uni.example", "Mark Frickel: author dashboard shows 0 views", "My author dashboard shows 0 views for all my cases since Friday. Is something broken?", "Replied with a dashboard refresh fix · LC-410"],
  ["Liyao Pan", "liyao.pan@uni.example", "Liyao Pan asks how to share a case with students", "How do I share a case with my students? I can't find the link option.", "Replied with the share-link steps · LC-411"],
  ["Dana Whitfield", "d.whitfield@uni.example", "Dana Whitfield: password reset email never arrives", "I never get the password reset email. Help?", "Replied with the resend steps · LC-412"],
  ["Tomas Reyes", "tomas.reyes@college.example", "Tomas Reyes asks to change an assignment due date", "How to change the due date once an assignment is published?", "Replied with the due-date steps · LC-413"],
  ["Priya Raman", "priya.raman@uni.example", "Priya Raman: invoice shows the wrong institution", "Our invoice has the wrong institution name. Can you fix it?", "Replied with the invoice update steps · LC-414"],
  ["Jon Ekberg", "jon.ekberg@college.example", "Jon Ekberg: captions missing on case video 4", "Captions are missing on video 4 in my case. Not working for students.", "Replied with the captions guide · LC-415"],
  ["Carla Mendes", "carla.mendes@uni.example", "Carla Mendes asks how to export the gradebook", "How do I export the gradebook to CSV?", "Replied with the export steps · LC-416"],
  ["Ben Okafor", "ben.okafor@college.example", "Ben Okafor: student can't join the section", "A student gets an error when joining my section with the code.", "Replied with the section-code fix · LC-417"],
  ["Hannah Liu", "hannah.liu@uni.example", "Hannah Liu: audio cuts out in the case player", "The audio cuts out after two minutes in the player. Help please.", "Replied with browser steps · LC-418"],
  ["Omar Haddad", "omar.haddad@uni.example", "Omar Haddad asks how to add a TA", "How do I add a TA to my course?", "Replied with the roles steps · LC-419"],
  ["Sofia Rossi", "sofia.rossi@college.example", "Sofia Rossi: case library search returns nothing", "Search returns nothing for 'ethics'. Is it broken?", "Replied with the search tip · LC-420"],
  ["Greg Palmer", "greg.palmer@uni.example", "Greg Palmer asks how to archive last term's sections", "How do I archive last term's sections?", "Replied with the archive steps · LC-421"],
  ["Nina Volkova", "nina.volkova@uni.example", "Nina Volkova can't download her certificate", "I can't download my completion certificate, it errors out.", "Replied with the certificate fix · LC-422"],
];
const supportItem = (k: number, id: string, receivedAt: number, edited = false): Item => {
  const [name, email, title, body, outcome] = SUPPORT[k % SUPPORT.length];
  const ticket = /LC-\d+/.exec(outcome)![0];
  const run = doneRun("b-support", receivedAt + MIN, [["Read the thread", "Gmail · LiveCase"], ["Matched a known issue", "Skill · support-triage"], ["Drafted the reply", "Skill · livecase-support"], [`Filed ${ticket}`, "Linear"], ["Sent the reply", "Gmail · LiveCase"], ["Archived the thread", "Gmail · LiveCase"]], outcome);
  const draft: Draft = { channel: "email", from: ME.email!, to: [email], subject: `Re: ${title}`, body: `Hi ${name.split(" ")[0]}, ${outcome.split(" · ")[0].replace("Replied with", "here is")}. Let me know if it still fails.`, status: "sent", editedByYou: edited || undefined };
  return item({ id, sourceId: SRC.gmailLc, title, preview: body, body, from: P(name, email, "University"), workspaceId: WS.lc, status: "handled", receivedAt, ownerBucketId: "b-support", run, draft, confidence: 0.94 });
};

function gen(bucket: string, k: number, ws: string): Gen {
  switch (bucket) {
    case "b-news": { const t = NEWS[k % NEWS.length]; const unsub = k >= 38; return { title: t, from: P(t.split(" · ")[0], `${slug(t.split(" · ")[0])}@news.example`), body: "View in browser · Unsubscribe from this newsletter", steps: unsub ? [["Check the sender", "Gmail"], ["Unread for 30 days", "Rule"], ["Unsubscribed", "Gmail"]] : [["Check the sender", "Gmail"], ["Archived", "Gmail"]], outcome: unsub ? "Unsubscribed" : "Archived" }; }
    case "b-slack": { const [ch, text] = SLACK[k % SLACK.length]; const task = k % 5 === 4; return { title: `${ch}: ${text}`, from: P(["Sam", "Maya", "Jo", "Ravi"][k % 4]), body: text, steps: task ? [["Read the thread", "Slack"], ["Added to tasks", "Scout"]] : [["Read the thread", "Slack"], ["Replied in thread", "Slack"]], outcome: task ? "Added to tasks" : "Replied in thread" }; }
    case "b-receipts": { const t = RECEIPTS[k % RECEIPTS.length]; const amt = t.split(" · ")[1] ?? ""; return { title: t, from: P(t.split(" ")[0], `billing@${slug(t.split(" ")[0])}.example`), body: `Receipt ${amt}. Payment received.`, steps: [["Read the receipt", "Gmail"], ["Extracted the amount", "Rule"], ["Filed to Drive", "Google Drive"]], outcome: `Filed to Drive · ${amt}` }; }
    case "b-cold": { const t = COLD[k % COLD.length]; const muted = k >= 10; return { title: t, from: P(`Alex from Outreach ${k + 1}`, `alex${k}@growth.example`, "Growth Co"), body: "I wanted to share a quick partnership idea.", steps: muted ? [["Read the pitch", "Gmail"], ["Declined politely", "Gmail"], ["Muted the sender", "Gmail"]] : [["Read the pitch", "Gmail"], ["Declined politely", "Gmail"]], outcome: muted ? "Muted sender" : "Declined politely" }; }
    case "b-cal": { const t = CAL[k % CAL.length]; const clash = k % 4 === 3; return { title: `Invite: ${t}`, from: P("Calendar", "calendar@invite.example"), body: t, steps: [["Checked your calendar", "Google Calendar"], [clash ? "Declined (clash)" : "Accepted", "Google Calendar"]], outcome: clash ? "Declined (clash)" : "Accepted · added to calendar" }; }
    default: { const tasks = k === 5 ? 1 : 2; const n = `${tasks} task${tasks > 1 ? "s" : ""}`; return { title: MEET[k % MEET.length], from: P("Meeting attendees"), body: "Summary and action items.", steps: [["Read the notes", ws === WS.rs ? "Zoom" : "Google Meet"], ["Sent the follow-up", "Gmail"], [`Made ${n}`, "Scout"]], outcome: `Follow-up sent · ${n}` }; }
  }
}
/** bucket, then per-workspace counts [lc, rs, pa, pe]. Column sums are 49 / 29 / 22 / 18 = 118. */
const MATRIX: [string, number[]][] = [["b-news", [4, 9, 17, 11]], ["b-support", [14, 0, 0, 0]], ["b-slack", [11, 8, 0, 0]], ["b-receipts", [7, 5, 3, 2]], ["b-cold", [6, 4, 1, 1]], ["b-cal", [3, 1, 1, 4]], ["b-meet", [4, 2, 0, 0]]];
const WS_ORDER = [WS.lc, WS.rs, WS.pa, WS.pe];

/** The 118 handled items. Within a bucket, archived / declined come before unsubscribed / muted. */
export function handledItems(): Item[] {
  const out: Item[] = [];
  let g = 0;
  for (const [bucket, counts] of MATRIX) {
    let k = 0;
    counts.forEach((n, wi) => {
      const ws = WS_ORDER[wi];
      for (let j = 0; j < n; j++, k++, g++) {
        const receivedAt = SINCE + (g * 4 + 1) * MIN;
        if (bucket === "b-support") { out.push(supportItem(k, `h-${g}`, receivedAt)); continue; }
        const x = gen(bucket, k, ws);
        const sourceId = bucket === "b-slack" ? (ws === WS.lc ? SRC.slackLc : SRC.slackRs) : bucket === "b-meet" ? (ws === WS.lc ? SRC.meetLc : SRC.zoomRs)
          : ws === WS.lc ? SRC.gmailLc : ws === WS.rs ? SRC.gmailRs : ws === WS.pa ? SRC.gmailPa : k % 2 ? SRC.gmailDev : SRC.gmailPe;
        out.push(item({ id: `h-${g}`, sourceId, title: x.title, from: x.from, body: x.body, preview: x.body, workspaceId: ws, status: "handled", receivedAt, ownerBucketId: bucket, run: doneRun(bucket, receivedAt + MIN, x.steps, x.outcome), confidence: (90 + (k % 9)) / 100 }));
      }
    });
  }
  return out;
}

/** 27 more Support items earlier this week and 29 the week before, so the bucket page shows 41 handled (+12). */
export function supportHistory(): Item[] {
  const out: Item[] = [];
  for (let k = 0; k < 56; k++) {
    const thisWeek = k < 27;
    const d = thisWeek ? -(1 + (k % 6)) : -(8 + (k % 6));
    out.push(supportItem(k + 3, `sh-${k}`, at(d, 9 + (k % 9), (k * 7) % 60), thisWeek && k % 9 === 4));
  }
  return out;
}

// ---------- Waiting on others (15) ----------

/** id, workspace, source, title, on, what, nudge day offset */
const W: [string, string, string, string, string, string, number][] = [
  ["w-1", WS.lc, SRC.gmailLc, "Pilot overview sent to Steven Hyde", "Steven Hyde", "reply due Wed", 2],
  ["w-2", WS.lc, SRC.gmailLc, "Call with Anamika Sinha", "Anamika Sinha", "confirming Thursday call", 2],
  ["w-3", WS.lc, SRC.gmailLc, "Mark Frickel: confirm the dashboard fix", "Mark Frickel", "confirming the fix", 2],
  ["w-4", WS.lc, SRC.gmailLc, "Contract for Texas A&M", "Dana Whitfield", "signing the contract", 3],
  ["w-5", WS.lc, SRC.gmailLc, "ASU pilot feedback", "Priya Raman", "sending pilot feedback", 2],
  ["w-6", WS.lc, SRC.slackLc, "Safari 17 freeze fix", "Engineering", "LC-402 in review", 1],
  ["w-7", WS.lc, SRC.gmailLc, "Chapter files for the spring case", "Joel Park", "sending chapter files", 3],
  ["w-8", WS.rs, SRC.slackRs, "Invoice #212", "Roadmap Tax", "invoice #212", 2],
  ["w-9", WS.rs, SRC.gmailRs, "Kickoff date for the site rebuild", "Mantle Tax", "picking a kickoff date", 2],
  ["w-10", WS.rs, SRC.gmailRs, "Logo files for Tucky", "Maya (designer)", "sending the logo files", 3],
  ["w-11", WS.rs, SRC.gmailRs, "Webflow agency quote", "Northside Agency", "sending a quote", 4],
  ["w-12", WS.pa, SRC.gmailPa, "Book fair vendor dates", "Scholastic rep", "confirming Dec 4", 2],
  ["w-13", WS.pa, SRC.gmailPa, "Assembly approval", "Principal Lowe", "approving the assembly", 3],
  ["w-14", WS.pe, SRC.gmailPe, "Plumber estimate", "Bright Plumbing", "sending an estimate", 2],
  ["w-15", WS.pe, SRC.gmailPe, "Passport appointment", "State office", "confirming the appointment", 4],
];
/** Waiting items sit in the backlog where the workspace already has something for you in focus. */
const WAITING_BACKLOG = new Set(["w-1", "w-2", "w-3", "w-4", "w-5", "w-8", "w-9", "w-11", "w-15"]);
export const waitingItems = (): Item[] => W.map(([id, ws, src, title, on, what, nudge], i) => item({
  id, lane: WAITING_BACKLOG.has(id) ? "backlog" : "focus", sourceId: src, title, from: P(on), workspaceId: ws, status: "waiting", receivedAt: SINCE + (i * 28 + 14) * MIN,
  waiting: { on, what, nudgeAt: at(nudge, 9) }, preview: `${on}: ${what}`,
}));

// ---------- The 9 to check ----------

const slackData = (workspace: string, channel: string, sender: Person, atMs: number, text: string): ItemData => ({ kind: "slack", workspace, channel, sender, at: atMs, text, replies: [] });
export function toCheckItems(): Item[] {
  const steven = P("Steven Hyde", "steven.hyde@boisestate.example", "Boise State");
  const stevenThread: Message[] = [
    msg("sh1", steven, at(-4, 10, 20), "Hi Denis, thanks for the demo last week. Our department is curious about a pilot for next term."),
    msg("sh2", ME, at(-4, 15, 5), "Happy to set one up. Attached is the pilot overview, let me know what size you have in mind.", [{ name: "LiveCase-overview.pdf", size: "180 KB" }]),
    msg("sh3", steven, at(0, 7, 12), "Thanks! Could you send pilot pricing for 3 sections next term? We would start in January."),
  ];
  const stevenRun: Run = { bucketId: "b-sales", status: "paused", startedAt: at(0, 7, 13), after: "After you approve: send, log in Lucy, follow up Nov 20 if no reply", steps: [
    step(1, "Read the thread", "Gmail · LiveCase", "done", at(0, 7, 13)), step(2, "Looked up Steven in Lucy", "Lucy", "done", at(0, 7, 13)), step(3, "Read the meeting notes", "Google Meet", "done", at(0, 7, 14)),
    step(4, "Pulled the pilot price sheet", "Price sheet", "done", at(0, 7, 14)), step(5, "Drafted the reply", "Skill · sales-reply", "done", at(0, 7, 15)),
    step(6, "Quote for 3 sections", "Rule", "paused", at(0, 7, 15), "Paused: a quote over $1,000 needs your OK"), step(7, "Send, log in Lucy, follow up Nov 20", "Gmail · LiveCase", "pending"),
  ] };
  const callRun = (bucketId: string, label: string, tool: string): Run => ({ bucketId, status: "paused", startedAt: at(0, 7, 30), steps: [step(1, "Read the message", tool, "done", at(0, 7, 31)), step(2, label, "Rule", "paused", at(0, 7, 31)), step(3, "After you approve", tool, "pending")] });
  const base = { status: "to_check" as const, lane: "focus" as const };
  const own = { stoppedFor: "client messages always get your eyes", ownerBucketId: "b-client" };
  return [
    item({ ...base, ...own, id: "tc-1", sourceId: SRC.slackRs, title: "Roadmap Tax asks to move Thursday's review call", workspaceId: WS.rs, receivedAt: at(0, 8, 5), from: P("Priyanka Shah", undefined, "Roadmap Tax"), followThrough: true,
      myCall: { kind: "send_link", label: "Send link", summary: "Reply with your booking link for Friday or Monday" }, confidence: 0.91, run: callRun("b-client", "Client message", "Slack · Recursive"),
      data: slackData("recursive.slack.com", "#roadmap-tax", P("Priyanka Shah", undefined, "Roadmap Tax"), at(0, 8, 5), "Hi Denis, can we move Thursday's review call? Something came up on our side.") }),
    item({ ...base, ...own, id: "tc-2", sourceId: SRC.slackRs, title: "Mantle Tax wants the site copy changed", workspaceId: WS.rs, receivedAt: at(0, 7, 48), from: P("Elena Park", undefined, "Mantle Tax"),
      myCall: { kind: "approve_send", label: "Approve & send", summary: "Confirm the copy change and send it to the team" }, confidence: 0.84, run: callRun("b-client", "Client message", "Slack · Recursive"),
      data: slackData("recursive.slack.com", "#mantle-tax", P("Elena Park", undefined, "Mantle Tax"), at(0, 7, 48), "Can we change the hero copy on the home page? Draft attached in the doc.") }),
    item({ ...base, ...own, id: "tc-3", sourceId: SRC.gmailRs, title: "CBAS asks about their invoice", workspaceId: WS.rs, receivedAt: at(0, 7, 31), from: P("Tom Briggs", "tom@cbas.example", "CBAS"),
      myCall: { kind: "approve_send", label: "Approve & send", summary: "Reply with the invoice and payment link" }, confidence: 0.89, run: callRun("b-client", "Client message", "Gmail · Recursive"), body: "Hi, could you resend the invoice for October? We can't find it." }),
    item({ ...base, id: "tc-4", sourceId: SRC.gmailLc, type: "code", title: "Case player freezes on Safari 17 (3 customers since 6 AM)", workspaceId: WS.lc, receivedAt: at(0, 7, 20), from: P("Hannah Liu", "hannah.liu@uni.example", "University"), ownerBucketId: "b-bug", followThrough: true,
      stoppedFor: "code changes need your review", myCall: { kind: "review_fix", label: "Review fix", summary: "A fix branch is ready in livecase-app; review the diff" }, confidence: 0.86, run: callRun("b-bug", "Prepared a fix branch", "livecase-app"),
      data: { kind: "code", repo: "livecase-app", branch: "fix/safari-17-freeze", pr: { number: 318, url: "https://github.example/livecase-app/pull/318", checks: "passing" }, ticket: "LC-431", customersAffected: 3, report: "The case player freezes after pressing play on Safari 17.", reproSteps: ["Open a case in Safari 17", "Press play", "The video stalls and the tab hangs"], diffSummary: "Guard the AudioContext resume call in player.ts" } }),
    item({ ...base, id: "tc-5", sourceId: SRC.gmailLc, type: "code", title: "Login loop on Edge (1 customer)", workspaceId: WS.lc, receivedAt: at(0, 6, 52), from: P("Jon Ekberg", "jon.ekberg@college.example", "College"), ownerBucketId: "b-bug", stoppedFor: "code changes need your review",
      myCall: { kind: "review_fix", label: "Review fix", summary: "Review the cookie fix for the Edge login loop" }, confidence: 0.80, run: callRun("b-bug", "Prepared a fix branch", "livecase-app"),
      data: { kind: "code", repo: "livecase-app", branch: "fix/edge-login-loop", ticket: "LC-432", customersAffected: 1, report: "After login on Edge I land on the login page again." } }),
    item({ ...base, id: "tc-6", sourceId: SRC.gmailLc, title: "Steven Hyde (Boise State) wants pilot pricing for 3 sections next term", workspaceId: WS.lc, receivedAt: at(0, 7, 12), from: steven, ownerBucketId: "b-sales", followThrough: true, confidence: 0.88,
      stoppedFor: "quotes over $1,000 need your OK", myCall: { kind: "approve_send", label: "Approve & send", summary: "Send the pilot quote for 3 sections and log it in Lucy" },
      context: [{ source: "Lucy", text: "Stage: Demo done (Nov 6). Boise State, 3 sections." }, { source: "Meeting notes", text: "Nov 6 demo: wants a spring term start, budget owner is the dept chair" }, { source: "Price sheet", text: "Pilot: $420 per section per term, 3 sections = $1,260" }, { source: "Past outcomes", text: "2 pilots closed at the same rate this fall" }],
      readFrom: ["Gmail · LiveCase", "Lucy", "Google Meet notes", "Price sheet"], run: stevenRun,
      reasoning: { considered: ["Send the standard pilot PDF without a number", "Offer a call first", "Quote 3 sections at the pilot rate"], chose: "Quote 3 sections at the pilot rate and attach LiveCase-pilot.pdf", confidence: 0.88, note: "Paused only because the quote is over $1,000." },
      draft: { channel: "email", from: "denis@livecase.example", to: [steven.email!], subject: "Re: Pilot for spring term?", body: "Hi Steven,\n\nFor 3 sections next term the pilot is $420 per section, $1,260 in total, including onboarding for your instructors. The details are in the attached sheet.\n\nWant me to hold a January start?\n\nDenis", attachments: [{ name: "LiveCase-pilot.pdf", size: "212 KB" }], status: "waiting" },
      data: { kind: "email", account: "denis@livecase.example", thread: stevenThread, openUrl: "https://mail.google.example/thread/sh" } }),
    item({ ...base, id: "tc-7", sourceId: SRC.gmailLc, title: "Liyao Pan asks what the demo will cover", workspaceId: WS.lc, receivedAt: at(0, 6, 40), from: P("Liyao Pan", "liyao.pan@uni.example", "University"), ownerBucketId: "b-sales", stoppedFor: "new customer",
      myCall: { kind: "approve_send", label: "Approve & send", summary: "Send the demo agenda and two time slots" }, confidence: 0.85, run: callRun("b-sales", "New customer", "Gmail · LiveCase"), body: "What will the demo cover? We want to see authoring and the student view." }),
    item({ ...base, id: "tc-8", sourceId: SRC.gmailLc, title: "Northwind Learning pitches a \"co-branded case series\"", workspaceId: WS.lc, receivedAt: at(0, 6, 15), from: P("Kyle Novak", "kyle@northwind.example", "Northwind Learning"), ownerBucketId: "b-cold", confidence: 0.62, stoppedFor: "low confidence (62%)",
      myCall: { kind: "approve_decline", label: "Approve & decline", summary: "Decline politely and mute the sender" }, run: callRun("b-cold", "Low confidence", "Gmail · LiveCase"), body: "We would love to explore a co-branded case series with LiveCase." }),
    item({ ...base, id: "tc-9", sourceId: SRC.gmailRs, title: "SEO agency pitches Recursive Solutions", workspaceId: WS.rs, receivedAt: at(0, 5, 55), from: P("Lena Fox", "lena@rankboost.example", "RankBoost"), ownerBucketId: "b-cold", confidence: 0.68, stoppedFor: "low confidence (68%)",
      myCall: { kind: "approve_decline", label: "Approve & decline", summary: "Decline politely and mute the sender" }, run: callRun("b-cold", "Low confidence", "Gmail · Recursive"), body: "We can double your organic traffic with our backlinks package." }),
  ];
}
