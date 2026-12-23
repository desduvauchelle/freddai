import type { Proposal, Todo, Verification } from "./api";
import { formatIsoWhen } from "../../google";

/** The slice of a session the explanation needs; a full `Session` fits. */
import type { AssistantDigest } from "@freddai/shared/agent/types";
export type { AssistantDigest };
export type WaitingThread = {
  id: string; title: string; status: string; error?: string | null;
  /** Epoch ms of the last change to the session (`Session.updated`). */
  updated?: number;
  summary?: {
    first_user_text: string | null; last_assistant_text: string | null;
    /** Epoch ms of the thread's newest message. */
    last_message_at?: number | null;
    /** Structured pieces of the assistant's last message (STATUS / DECIDE / YOU CHECK / TLDR); absent on old data. */
    last_assistant_digest?: AssistantDigest | null;
  } | null;
};
export type WaitingItem = { type: "proposal"; proposal: Proposal } | { type: "todo"; todo: Todo };
export type WaitingContext = {
  threadsById: Readonly<Record<string, WaitingThread | undefined>>;
  projectsById: Readonly<Record<string, { name: string; color?: string } | undefined>>;
  todosById: Readonly<Record<string, Todo | undefined>>;
  commanderName: string;
  /** Pending proposals keyed by the to-do they belong to (so a to-do card can say "Approval pending"). */
  proposalsByTodoId?: Readonly<Record<string, Proposal | undefined>>;
};
export type TodoKind = "decision" | "review" | "approval";
export type ThreadLive = "running" | "waiting" | "idle" | "failed" | "missing";
/** `quiet` is true for a finished thread: nothing to flag on a card. Running, waiting, failed and stopped threads are not quiet. */
export type ThreadState = { title: string; live: ThreadLive; label: string; lastActiveAt: number | null; quiet: boolean };
export type ThreadBrief = { label: string; text: string };
/** What a card shows as the thread's outcome: `markdown` is rendered by the app's markdown renderer, `status` is the thread card's STATUS value. */
export type ThreadResult = { label: string; markdown: string; status: string | null };
/** The original ask: `short` is one plain-text line for the card, `full` the whole ask (markdown source) for a tooltip. */
export type TodoAsk = { short: string; full: string };
/** Everything a to-do card shows. Every field answers: what is this, what is asked, what happens next. */
export type TodoView = {
  kind: TodoKind;
  /** Pill text; `tone` picks its colour. */
  pill: string;
  thread: ThreadState & { id: string | null; /** "3 hours ago", or "" when unknown. */ activeAgo: string };
  /** How the card lets the owner answer: "inline" (options and reply box, the thread is idle or running), "in_thread" (the thread waits on its own question/permission, which a queued message cannot answer), "none" (no thread, or not a decision). */
  replyMode: "inline" | "in_thread" | "none";
  /** The thread's own STATUS line, e.g. "DECISION NEEDED". */
  threadSays: string | null;
  headline: string; detail: string | null;
  brief: ThreadBrief | null;
  /** Master Chief's one question for the owner (`user_question`); shown as the card's main line. Null when absent. */
  userQuestion: string | null;
  /** The ask reduced to its first plain-text line. */
  ask: TodoAsk;
  /** The thread's latest outcome as markdown; null when the thread said nothing usable. */
  result: ThreadResult | null;
  /** "2 of 3 checks met"; only when the to-do has checks. */
  checks: string | null;
  /** Concrete decision options (2 to 5), decision kind only. */
  options: string[];
  /** "3 hours ago" age of the to-do. */
  age: string;
  /** Tooltip text for the status buttons. */
  tips: { yes: string; drop: string; open: string };
};
export type Described = {
  kind: "proposal" | "todo";
  /** Header tag; `tone` picks its colour. */
  tag: string; tone: "ask" | "ok" | "bad";
  projectName: string | null; projectColor?: string;
  /** Explanation rows: one plain sentence each. */
  request: string; done: string; question: string;
  yes: string; no: string;
  /** Todos only: what "Drop it" does. */
  drop: string | null;
  yesLabel: string; noLabel: string; dropLabel: string | null;
  threadId: string | null; threadLabel: string;
  details: { prompt: string | null; verification: Verification[] };
  /** ISO time the item arrived (proposal created / todo last updated). */
  at: string;
  /** Present only for suggestions that came from an email. All strings are untrusted mail content: render as plain text. */
  emailSource?: EmailSource;
  /** To-dos only. */
  todo?: TodoView;
  /** Proposals only: the concrete thing being approved, under a precise label ("Message to send"); null when the question already says it all. */
  payload?: { label: string; text: string } | null;
  /** Proposals only: the linked to-do's title. */
  forTodo?: string | null;
  /** Proposals only: what the thread said last (same rule as a to-do card). */
  brief?: ThreadBrief | null;
  /** Proposals only: `brief` as renderable markdown. */
  result?: ThreadResult | null;
};
/** One plain-text line for the "From an email" row: sender, subject, receiving account, date. Never interpreted as markup. */
/** "Full access" / "Ask for approval" for a proposal that starts a thread; null when the proposal carries no level. */
export const startLevelLabel = (p: Pick<Proposal, "permission_mode">) => p.permission_mode === "bypass" ? "Full access" : p.permission_mode === "ask" ? "Ask for approval" : null;
export const emailSourceLine = (s: EmailSource) =>
  [s.from.trim() || "Unknown sender", s.subject.trim() ? `“${s.subject.replace(/\s+/g, " ").trim()}”` : "(no subject)", s.account.trim() && `to ${s.account.trim()}`, formatIsoWhen(s.date.trim())].filter(Boolean).join(" · ");
export type EmailSource = { from: string; subject: string; account: string; date: string; reason: string };

const clip = (s: string, n: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const firstSentence = (s: string) => (s.trim().split(/\n|(?<=[.!?])\s/)[0] ?? "").trim();
const noPeriod = (s: string) => s.trim().replace(/[.\s]+$/, "");
const str = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : "";
const sentence = (s: string) => /[.!?”"]$/.test(s) ? s : `${s}.`;

const STATUS_WORD: Record<string, string> = { done: "finished", failed: "failed", running: "still running", starting: "still starting", waiting: "waiting for an answer", stopped: "stopped" };
export const threadStatusWord = (status: string) => STATUS_WORD[status] ?? (status || "in an unknown state");

/** "12 min ago" style age; falls back to "" for unparsable input so nothing reads "NaN". */
export function relativeAge(iso: string | null | undefined, now = Date.now()): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return "";
  const m = Math.max(0, Math.round((now - t) / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} ${h === 1 ? "hour" : "hours"} ago`;
  const d = Math.round(h / 24);
  return `${d} ${d === 1 ? "day" : "days"} ago`;
}

/** What the thread has done so far, as one sentence (or two when there is an error). */
function threadProgress(thread: WaitingThread | undefined, missing: string): string {
  if (!thread) return missing;
  const parts = [`“${thread.title}” ${threadStatusWord(thread.status)}.`];
  if (thread.status === "failed" && thread.error) parts.push(`Error: ${clip(thread.error, 160)}`);
  const last = thread.summary?.last_assistant_text;
  if (last) parts.push(`Last said: ${clip(last, 160)}`);
  return parts.join(" ");
}

const GOOGLE_TRIGGER_TOOLS = new Set(["freddai_save_google_trigger", "freddai_google_trigger_action"]);
const SCHEDULE_TOOLS = new Set(["freddai_save_schedule", "freddai_schedule_action"]);

const emailSourceOf = (s: NonNullable<Proposal["source"]>): EmailSource => ({ from: String(s.from ?? ""), subject: String(s.subject ?? ""), account: String(s.account ?? ""), date: String(s.date ?? ""), reason: String(s.reason ?? "") });

function describeProposal(p: Proposal, ctx: WaitingContext): Described {
  const args = p.arguments ?? {};
  const project = p.project ? ctx.projectsById[p.project] : undefined;
  const projectName = project?.name ?? null;
  const name = ctx.commanderName;
  const linked = p.todo_id ? ctx.todosById[p.todo_id] : undefined;
  const summary = noPeriod(p.summary || "do something (no description was given)");
  const request = linked ? `To-do: ${linked.title}.` : `${name} wants to ${summary}.`;
  const prompt = str(args.prompt) || null;
  const where = projectName ?? "the project";
  const base = { kind: "proposal" as const, tag: "Approval pending", tone: "ask" as const, projectName, projectColor: project?.color, request, drop: null, dropLabel: null, noLabel: "No, don't", threadId: null as string | null, threadLabel: "Open conversation", details: { prompt, verification: [] as Verification[] }, at: p.created_at, ...(p.source?.kind === "email" ? { emailSource: emailSourceOf(p.source) } : {}) };

  // Where "Open conversation" goes by default: the thread that asked.
  const caller = p.caller_thread ?? null;

  switch (p.tool) {
    case "freddai_start_task":
      return { ...base, threadId: caller, done: "Nothing yet. This would start new work.", question: `Start this task in ${where}?`,
        yes: `A new thread starts in ${where} with the instructions below, and ${name} reports back when it finishes.`, no: "Nothing starts. The proposal is dismissed.", yesLabel: "Yes, start it" };
    case "freddai_send_message": {
      const id = str(args.thread) || null, thread = id ? ctx.threadsById[id] : undefined;
      const mode = args.mode === "interrupt" ? " It will interrupt what it is doing." : " It will be queued after its current work.";
      const label = thread ? `“${thread.title}”` : "that thread";
      return { ...base, threadId: id ?? caller, threadLabel: "Open thread", details: { prompt: str(args.message) || str(args.text) || prompt, verification: [] },
        done: id ? threadProgress(thread, "The thread is no longer available.") : "Nothing yet. No target thread was named.",
        question: `Send this message to ${label}?${id ? mode : ""}`,
        yes: "The message is sent to that thread.", no: "Nothing is sent.", yesLabel: "Yes, send it" };
    }
    case "freddai_gmail_send":
    case "freddai_mail_send": {
      const to = Array.isArray(args.to) ? args.to.map(String).join(", ") : str(args.to);
      const subject = str(args.subject);
      return { ...base, done: "Nothing yet. The email has not been sent.", question: `Send this email to ${to || "the recipient"}?${subject ? ` Subject: “${subject}”.` : ""}`,
        yes: "The email is sent from your Google account right away.", no: "Nothing is sent.", yesLabel: "Yes, send it",
        details: { prompt: str(args.body) || str(args.text) || prompt, verification: [] } };
    }
    case "freddai_soul_propose": {
      const reason = str(args.reason);
      return { ...base, done: "Nothing yet.", question: `Let ${name} change its own instructions?${reason ? ` Reason: ${noPeriod(reason)}.` : ""}`,
        yes: `${name} updates its own instructions as proposed.`, no: "Its instructions stay as they are.", yesLabel: "Yes, allow" };
    }
    default: {
      let question: string, yes: string;
      if (SCHEDULE_TOOLS.has(p.tool) || GOOGLE_TRIGGER_TOOLS.has(p.tool)) {
        question = `Allow this schedule change? ${sentence(summary.charAt(0).toUpperCase() + summary.slice(1))}`;
        yes = "The schedule change is applied.";
      } else if (/^freddai_calendar_/.test(p.tool)) {
        question = `Make this calendar change? ${sentence(summary.charAt(0).toUpperCase() + summary.slice(1))}`;
        yes = "The calendar is changed as described.";
      } else { question = `Allow ${name} to ${summary}?`; yes = "It goes ahead as described."; }
      return { ...base, done: "Nothing yet.", question, yes, no: "Nothing changes. The proposal is dismissed.", yesLabel: "Yes, allow" };
    }
  }
}

const digestOf = (t: WaitingThread | undefined) => t?.summary?.last_assistant_digest ?? null;
const hasText = (v: string | null | undefined): v is string => !!v && v.trim().length > 0;

/** What kind of answer the to-do wants. See the order of the rules: approval, then decision, else review. */
export function classifyTodo(todo: Todo, thread: WaitingThread | undefined, pendingProposalForTodo?: Proposal | null): TodoKind {
  const title = todo.title.trim();
  if ((pendingProposalForTodo && pendingProposalForTodo.todo_id === todo.id && pendingProposalForTodo.status === "pending") || /^approv(e|al)\b/i.test(title)) return "approval";
  if (hasText(todo.user_question)) return "decision";
  const digest = digestOf(thread), digestStatus = (digest?.status ?? "").trim().toUpperCase();
  const text = `${todo.title}\n${todo.description ?? ""}`;
  if (/^(decide|decision|choose|pick|which)\b/i.test(title) || title.endsWith("?") || /DECISION NEEDED|BLOCKED/i.test(text)
    || digestStatus === "DECISION NEEDED" || digestStatus === "BLOCKED" || hasText(digest?.decide) || thread?.status === "waiting") return "decision";
  return "review";
}

const LIVE_LABEL: Record<string, [ThreadLive, string]> = {
  running: ["running", "Still running"], starting: ["running", "Still running"], waiting: ["waiting", "Waiting for your answer"],
  done: ["idle", "Idle, finished"], stopped: ["idle", "Idle, stopped"], failed: ["failed", "Failed"],
};
/** The linked thread's identity and liveness. `now` is unused today; kept so callers can pass one clock. */
export function threadState(thread: WaitingThread | undefined, _now: number = Date.now()): ThreadState {
  if (!thread) return { title: "", live: "missing", label: "No linked thread", lastActiveAt: null, quiet: true };
  const [live, label] = LIVE_LABEL[thread.status] ?? ["idle", "Idle"] as [ThreadLive, string];
  const at = thread.summary?.last_message_at ?? thread.updated ?? null;
  return { title: thread.title, live, label, lastActiveAt: typeof at === "number" && at > 0 ? at : null, quiet: thread.status === "done" };
}

/** The thread's own STATUS line ("DECISION NEEDED"), or null. */
export const threadSays = (thread: WaitingThread | undefined): string | null => str(digestOf(thread)?.status) || null;

/** The to-do's real question: its title without a leading Decide:/Approve:/Review: (the pill carries that). */
const PREFIX = /^\s*(?:decide|decision|approve|review)\s*[:\-–—]\s*/i;
const PLUMBING = /^thread (paused|finished|stopped|ended)\b/i;
const flat = (t: string) => t.replace(/\s+/g, " ").trim();
const unEllipsis = (t: string) => t.replace(/\s*(…|\.{3})\s*$/, "").trim();
/** First sentence of `text` (or its first line) and the untouched remainder. */
function splitFirstSentence(text: string): [string, string] {
  const m = /^(.+?[.!?])(?:\s+|$)/s.exec(text);
  const first = m ? m[1]! : (text.split("\n")[0] ?? text);
  return [first.trim(), text.slice(first.length).trim()];
}
/** Cuts at a word boundary near `max`; returns the clipped head (with …) and where the cut happened. */
function clipAtWord(text: string, max: number): [string, number] {
  if (text.length <= max) return [text, text.length];
  const cut = text.lastIndexOf(" ", max - 1);
  const at = cut > max / 2 ? cut : max - 1;
  return [`${text.slice(0, at).trimEnd()}…`, at];
}
export function todoQuestion(todo: Todo, thread?: WaitingThread): { headline: string; detail: string | null } {
  const stripped = todo.title.replace(PREFIX, "").trim();
  const description = (todo.description ?? "").trim();
  const plumbing = !description || PLUMBING.test(description);
  const same = (a: string, b: string) => flat(a).toLowerCase() === flat(b).toLowerCase();
  const usable = !plumbing;
  if (stripped && usable) {
    // A title that is only a clipped copy of the description's start: the description's first sentence is the real headline.
    const t = flat(unEllipsis(stripped)).toLowerCase();
    const clipped = /(…|\.{3})\s*$/.test(stripped) || stripped.length >= 50;
    if (t && clipped && flat(description).toLowerCase().startsWith(t) && flat(description).length > t.length) {
      const [first, rest] = splitFirstSentence(description);
      const [headline, at] = clipAtWord(first, 160);
      const remainder = headline === first ? rest : description.slice(at).trim();
      return { headline, detail: remainder && !same(remainder, headline) ? remainder : null };
    }
  }
  const prefixed = stripped !== todo.title.trim();
  const cap = (h: string) => prefixed ? h.charAt(0).toUpperCase() + h.slice(1) : h;
  if (stripped) return { headline: cap(stripped), detail: usable && !same(description, stripped) && !same(description, todo.title.trim()) ? description : null };
  if (usable) { const [first, rest] = splitFirstSentence(description); const [headline, at] = clipAtWord(first, 160); return { headline, detail: (headline === first ? rest : description.slice(at).trim()) || null }; }
  return { headline: str(thread?.summary?.first_user_text) || "This to-do has no title or description.", detail: null };
}

/** Pulls a trailing "…" that landed on its own line back onto the last word. */
const attachEllipsis = (t: string) => t.replace(/\s+(…|\.{3})\s*$/, "$1");
/** One newline between paragraphs, no trailing space, ellipsis attached to the last word. */
export const tidyBlock = (t: string) => attachEllipsis(t.split(/\r?\n/).map(l => l.trimEnd()).filter(l => l.trim()).join("\n").trim());

/** A short block about what the thread said last. Never an arbitrary line. */
export function threadBrief(thread: WaitingThread | undefined, kind: TodoKind): ThreadBrief | null {
  if (!thread) return null;
  if (thread.status === "failed" && hasText(thread.error)) return { label: "Why it failed", text: thread.error.trim() };
  const digest = digestOf(thread);
  if (kind === "decision" && hasText(digest?.decide)) return { label: "What the thread is asking", text: tidyBlock(digest.decide) };
  if (hasText(digest?.you_check)) return { label: "What to check", text: tidyBlock(digest.you_check) };
  if (hasText(digest?.tldr)) return { label: "Latest from the thread", text: tidyBlock(digest.tldr) };
  const last = thread.summary?.last_assistant_text;
  if (hasText(last)) { const t = tidyBlock(last); return { label: "Latest from the thread", text: /(…|\.{3})$/.test(t) ? t : `${t}…` }; }
  return null;
}

const OPTION_LINE = /^\s*(?:option\s+[A-Za-z0-9]+\s*[:.)\-–—]\s*|[-*•]\s+|\d{1,2}[.)]\s+|\(?[A-Za-z][.)]\s+)(.+?)\s*$/i;
/** `text` without its option lines (the preamble/question), blank lines collapsed. Only meaningful when `deriveOptions(text)` found options. */
export function withoutOptions(text: string): string {
  return tidyBlock(text.split(/\r?\n/).filter(l => !OPTION_LINE.test(l)).join("\n"));
}
/** Concrete choices listed in `text` (bullets, numbers, letters, "Option A:"); [] unless there are 2 to 5. */
export function deriveOptions(text: string | null | undefined): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = OPTION_LINE.exec(line);
    const body = m?.[1]?.replace(/\*\*|__/g, "").replace(/\s+/g, " ").trim();
    if (body) out.push(clip(body, 120));
  }
  return out.length >= 2 && out.length <= 5 ? out : [];
}

/** Markdown syntax removed from one line: heading/quote/list markers, emphasis, code ticks, links and images reduced to their text. */
export function stripMarkdown(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+•]\s+|\d{1,3}[.)]\s+)+/, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`+([^`]*)`+/g, "$1").replace(/(\*\*|__)(.+?)\1/g, "$2").replace(/~~(.+?)~~/g, "$1")
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=$|[\s).,;:!?])/g, "$1$2")
    .replace(/\s+/g, " ").trim();
}
/** The first sentence or heading line of `text` as plain text: "## Evidence\n- `x`" is "Evidence". Empty when nothing is readable. */
export function plainFirstLine(text: string | null | undefined): string {
  let fenced = false;
  for (const raw of (text ?? "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) { fenced = !fenced; continue; }
    if (fenced || /^\s*([-*_=]\s*){3,}$/.test(raw)) continue;
    const line = stripMarkdown(raw);
    if (!line) continue;
    return line.split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/)[0]!.trim();
  }
  return "";
}
/**
 * The pieces of a thread card ("**STATUS: DONE**" ... "**PROOF**" ...) found in `text`, or null when it has none.
 * `proof` is the block under **PROOF** up to the next bold-only heading, rule or the end.
 */
export function extractThreadCard(text: string | null | undefined): { status: string | null; proof: string | null } | null {
  const src = (text ?? "").replace(/\r\n/g, "\n");
  const status = /^[ \t]*\*\*STATUS:\s*([^*\n]+?)\s*\*\*[ \t]*$/im.exec(src)?.[1]?.trim() || null;
  const lines = src.split("\n"), at = lines.findIndex(l => /^[ \t]*\*\*PROOF\*\*[ \t]*:?[ \t]*$/i.test(l));
  let proof: string | null = null;
  if (at >= 0) {
    const rest = lines.slice(at + 1), end = rest.findIndex(l => /^[ \t]*\*\*[^*\n]+\*\*[ \t]*$/.test(l) || /^[ \t]*(-{3,}|\*{3,}|_{3,})[ \t]*$/.test(l));
    proof = rest.slice(0, end < 0 ? rest.length : end).join("\n").trim() || null;
  }
  return status || proof ? { status, proof } : null;
}
/** The card's outcome block as markdown. A thread card shows only its PROOF (STATUS goes to `status`); other briefs show their own text. */
export function threadResult(thread: WaitingThread | undefined, brief: ThreadBrief | null): ThreadResult | null {
  if (!brief) return null;
  if (brief.label !== "Latest from the thread") return { label: brief.label, markdown: brief.text, status: null };
  const raw = thread?.summary?.last_assistant_text;
  const source = hasText(raw) ? raw : brief.text;
  const card = extractThreadCard(source);
  const markdown = (card?.proof ?? source).trim();
  return markdown ? { label: "Result", markdown, status: card?.status ?? null } : null;
}

const DECISION_YES_TIP = "Mark it decided. The to-do is closed without sending anything to the thread.";
/** The thread's own status chip only when it adds something the pill does not already say. */
function visibleThreadSays(kind: TodoKind, says: string | null): string | null {
  if (!says) return null;
  const s = says.trim().toUpperCase();
  if (kind === "decision" && s === "DECISION NEEDED") return null;
  if (kind === "review" && (s === "DONE" || s === "NEEDS YOUR CHECK")) return null;
  return says;
}
const TIPS = { yes: "Yes, it's done. The to-do is marked done.", drop: "Drop it. It is removed from the list without being done.", open: "Open thread" };
const PILL: Record<TodoKind, string> = { decision: "Decision needed", review: "Result to review", approval: "Approval pending" };

function describeTodo(t: Todo, ctx: WaitingContext, now = Date.now()): Described {
  const thread = t.thread ? ctx.threadsById[t.thread] : undefined;
  const project = t.project ? ctx.projectsById[t.project] : undefined;
  const kind = classifyTodo(t, thread, ctx.proposalsByTodoId?.[t.id]);
  const failed = kind === "review" && thread?.status === "failed";
  const state = threadState(thread, now);
  const { headline, detail } = todoQuestion(t, thread);
  const met = t.verification.filter(v => v.status === "met").length;
  const digest = digestOf(thread);
  const fromDigest = hasText(digest?.decide);
  const options = kind === "decision" && thread?.status !== "waiting" ? deriveOptions(fromDigest ? digest.decide : t.description) : [];
  let brief = threadBrief(thread, kind), shownDetail = detail ? tidyBlock(detail) || null : null;
  if (options.length) {
    // The options become buttons: show only what is left of the text they were read from.
    if (fromDigest && brief?.label === "What the thread is asking") { const rest = withoutOptions(brief.text); brief = rest ? { ...brief, text: rest } : null; }
    else if (!fromDigest && shownDetail) shownDetail = withoutOptions(shownDetail) || null;
  }
  const result = threadResult(thread, brief);
  if (brief) brief = { ...brief, text: brief.text.replace(/^(\s*)[-*]\s+/gm, "$1• ") };
  const view: TodoView = {
    kind, pill: failed ? "Failed, please check" : PILL[kind],
    thread: { ...state, id: t.thread, activeAgo: state.lastActiveAt ? relativeAge(new Date(state.lastActiveAt).toISOString(), now) : "" },
    replyMode: kind !== "decision" || !thread ? "none" : thread.status === "waiting" ? "in_thread" : "inline",
    threadSays: visibleThreadSays(kind, threadSays(thread)), headline, detail: shownDetail, brief, result,
    userQuestion: hasText(t.user_question) ? t.user_question.trim() : null,
    ask: { short: plainFirstLine(headline) || plainFirstLine(detail), full: [headline, detail].filter(Boolean).join("\n\n") },
    checks: t.verification.length ? `${met} of ${t.verification.length} checks met` : null,
    options, age: relativeAge(t.updated_at || t.created_at, now), tips: kind === "decision" ? { ...TIPS, yes: DECISION_YES_TIP } : TIPS,
  };
  return {
    kind: "todo", tag: view.pill, tone: failed ? "bad" : kind === "review" ? "ok" : "ask",
    projectName: project?.name ?? null, projectColor: project?.color,
    request: headline, done: view.brief?.text ?? "", question: headline, yes: TIPS.yes, no: "", drop: TIPS.drop,
    yesLabel: "Yes, it's done", noLabel: "", dropLabel: "Drop it",
    threadId: t.thread, threadLabel: "Open thread", details: { prompt: null, verification: t.verification }, at: t.updated_at || t.created_at, todo: view,
  };
}

/** The thing a proposal asks to approve, with a label that says what it is. */
function proposalPayload(p: Proposal): { label: string; text: string } | null {
  const a = p.arguments ?? {};
  const pick = (label: string, ...vals: unknown[]) => { const t = vals.map(str).find(Boolean); return t ? { label, text: tidyBlock(t) } : null; };
  switch (p.tool) {
    case "freddai_start_task": return pick("Task to start", a.prompt);
    case "freddai_send_message": return pick("Message to send", a.message, a.text, a.prompt);
    case "freddai_gmail_send":
    case "freddai_mail_send": return pick("Email to send", a.body, a.text, a.prompt);
    case "freddai_soul_propose": return pick("Proposed change to its instructions", a.text, a.content, a.instructions, a.change);
    default: return null;
  }
}

export function describeWaiting(item: WaitingItem, ctx: WaitingContext, now?: number): Described {
  if (item.type === "todo") return describeTodo(item.todo, ctx, now);
  const d = describeProposal(item.proposal, ctx);
  const linked = item.proposal.todo_id ? ctx.todosById[item.proposal.todo_id] : undefined;
  const linkedThread = d.threadId ? ctx.threadsById[d.threadId] : undefined, brief = threadBrief(linkedThread, "review");
  return { ...d, payload: proposalPayload(item.proposal), forTodo: linked?.title.trim() || null, brief, result: threadResult(linkedThread, brief) };
}
