/** Pure helpers for the manager's activity log: sentences, decision badges, filters, day grouping. */
import type { ActivityEntry } from "../commander/api";

const isWake = (tool: string) => /(^|_)(wake|wakeup|heartbeat)(_|$)/i.test(tool);

/** Lookup data used to turn ids in a log entry's arguments into names. */
export type ActivityContext = { threads?: readonly { id: string; title?: string | null }[]; projects?: readonly { id: string; name: string }[]; todos?: readonly { id: string; title?: string | null }[] };
type Args = Record<string, unknown>;

/** `args_summary` is JSON truncated at 300 chars by the host, so parsing can fail; null means "no detail available". */
export function parseActivityArgs(summary: string | null | undefined): Args | null {
  const text = summary?.trim();
  if (!text || text[0] !== "{") return null;
  try { const v: unknown = JSON.parse(text); return v && typeof v === "object" && !Array.isArray(v) ? v as Args : null; } catch { return null; }
}
/**
 * Like parseActivityArgs, but when the host truncated the JSON it still recovers every complete `"key":"string"` pair, plus a cut-off
 * trailing prompt/text/summary/body/title (long free text is clipped for display anyway). Other cut-off values are dropped.
 */
export function readActivityArgs(summary: string | null | undefined): Args | null {
  const strict = parseActivityArgs(summary);
  if (strict) return strict;
  const text = summary?.trim();
  if (!text || text[0] !== "{") return null;
  const out: Args = {};
  const unquote = (raw: string) => { try { return JSON.parse(`"${raw}"`) as string; } catch { return raw; } };
  for (const m of text.matchAll(/"([A-Za-z_]+)":"((?:[^"\\]|\\.)*)"/g)) out[m[1]] = unquote(m[2]);
  const tail = /"(prompt|text|summary|body|title)":"((?:[^"\\]|\\.)*)$/.exec(text);
  if (tail && !(tail[1] in out)) out[tail[1]] = unquote(tail[2]);
  return Object.keys(out).length ? out : null;
}
const str = (v: unknown): string => typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
const clip = (s: string, n = 70) => s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
const quote = (s: string) => `“${clip(s)}”`;

type Resolver = (args: Args, ctx: ActivityContext) => string;
/**
 * `verb` + `target` name the object ("Messaged “Title”"); `plain` is used when the payload carries no object. `noun` lets consecutive
 * entries of the same tool fold into "Messaged 2 threads" (`groupVerb` replaces `verb` there). `detail` lists secondary text for the
 * row's snippet, best first; anything repeating the label is skipped.
 */
type Spec = {
  read?: boolean; plain: string; make?: Resolver; verb?: string; target?: Resolver; groupVerb?: string; noun?: [string, string];
  detail?: (args: Args, ctx: ActivityContext) => string[];
};
const threadTitle = (id: string, ctx: ActivityContext) => str(ctx.threads?.find(t => t.id === id)?.title);
const projectName = (id: string, ctx: ActivityContext) => id ? str(ctx.projects?.find(p => p.id === id)?.name) : "";
const withTarget = (prefix: string, target: string, plain: string) => target ? `${prefix} ${quote(target)}` : plain;
const threadOf = (a: Args, ctx: ActivityContext) => { const id = str(a.thread); return id ? threadTitle(id, ctx) : ""; };

/** Every commander, manager and bridge tool, as a sentence. */
const SPECS: Record<string, Spec> = {
  freddai_context: { read: true, plain: "Checked the project context" },
  freddai_list_projects: { read: true, plain: "Listed projects" },
  freddai_list_agents: { read: true, plain: "Listed agents" },
  freddai_list_threads: { read: true, plain: "Listed threads", make: (a, c) => { const p = projectName(str(a.project), c); return p ? `Listed threads in ${quote(p)}` : "Listed threads"; } },
  freddai_read_thread: { read: true, plain: "Read a thread", verb: "Read thread", groupVerb: "Read", noun: ["thread", "threads"], target: threadOf },
  freddai_search_history: { read: true, plain: "Searched history", verb: "Searched history for", target: a => str(a.query) },
  freddai_list_schedules: { read: true, plain: "Listed schedules" },
  freddai_whatsapp_read: { read: true, plain: "Read a WhatsApp group", verb: "Read WhatsApp group", groupVerb: "Read", noun: ["WhatsApp group", "WhatsApp groups"], target: a => str(a.group) },
  freddai_todo_list: { read: true, plain: "Checked to-dos" },
  freddai_note_list: { read: true, plain: "Listed notes" },
  freddai_note_read: { read: true, plain: "Read a note", verb: "Read note", groupVerb: "Read", noun: ["note", "notes"], target: a => str(a.name) },
  freddai_memory_search: { read: true, plain: "Searched memory", verb: "Searched memory for", target: a => str(a.query) },
  freddai_procedure_search: { read: true, plain: "Searched procedures", verb: "Searched procedures for", target: a => str(a.query) },
  freddai_voice_dictionary_list: { read: true, plain: "Checked the voice dictionary" },
  freddai_voice_dictionary_preview: { read: true, plain: "Previewed voice corrections" },
  freddai_crm_list_contacts: { read: true, plain: "Listed contacts" },
  freddai_crm_get_contact: { read: true, plain: "Looked up a contact" },
  freddai_list_boards: { read: true, plain: "Listed boards" },
  freddai_get_board: { read: true, plain: "Read a board" },
  // deprecated alias: old threads and stored refresh instructions still call these
  freddai_list_pages: { read: true, plain: "Listed boards" },
  freddai_get_page: { read: true, plain: "Read a board" },
  freddai_vault_list: { read: true, plain: "Listed vault items" },
  freddai_vault_status: { read: true, plain: "Checked the vault" },
  freddai_browser_status: { read: true, plain: "Checked the browser" },
  freddai_browser_read: { read: true, plain: "Read a web page" },
  freddai_handoff_status: { read: true, plain: "Checked a handoff" },
  freddai_google_accounts: { read: true, plain: "Listed Google accounts" },
  freddai_mail_sources: { read: true, plain: "Checked connected mailboxes" },
  // The new thread's title is not in the log (only the prompt), so the prompt names it.
  freddai_start_task: { plain: "Started a thread", verb: "Started thread", groupVerb: "Started", noun: ["thread", "threads"], target: a => str(a.prompt), detail: (a, c) => [projectName(str(a.project), c)] },
  freddai_send_message: { plain: "Messaged a thread", verb: "Messaged", groupVerb: "Messaged", noun: ["thread", "threads"], target: threadOf, detail: a => [str(a.prompt)] },
  // The specific `review_result` entries are labelled by decision in `reviewSentence`; the generic duplicate of the same call is hidden when its specific entry exists.
  review_result: { plain: "Reviewed a result", detail: a => [str(a.question), str(a.outcome), str(a.reason)] },
  freddai_review_result: { plain: "Reviewed a result" },
  freddai_quote_reply: { plain: "Quoted your message" },
  freddai_todo_add: { plain: "Added a to-do", verb: "Added to-do", groupVerb: "Added", noun: ["to-do", "to-dos"], target: a => str(a.title), detail: (a, c) => [str(a.description), projectName(str(a.project), c)] },
  freddai_todo_update: { plain: "Updated a to-do", verb: "Updated to-do", groupVerb: "Updated", noun: ["to-do", "to-dos"], target: a => str(a.title), detail: a => [str(a.note), str(a.status).replace(/_/g, " ")] },
  freddai_note_write: { plain: "Wrote a note", verb: "Wrote note", groupVerb: "Wrote", noun: ["note", "notes"], target: a => str(a.name), detail: a => [str(a.body)] },
  freddai_memory_remember: { plain: "Remembered a fact", verb: "Remembered", groupVerb: "Remembered", noun: ["fact", "facts"], target: a => str(a.text), detail: a => [str(a.kind)] },
  freddai_memory_forget: { plain: "Forgot a memory" },
  freddai_propose: { plain: "Asked for approval", make: a => str(a.summary) ? `Asked for approval: ${clip(str(a.summary))}` : "Asked for approval", detail: a => [humanizeTool(str(a.tool))] },
  freddai_user_profile_update: { plain: "Updated your profile" },
  freddai_voice_dictionary_add: { plain: "Added a voice correction", make: a => str(a.heard) && str(a.replacement) ? `Added a voice correction: ${clip(str(a.heard))} to ${clip(str(a.replacement))}` : "Added a voice correction" },
  freddai_voice_dictionary_update: { plain: "Updated a voice correction" },
  freddai_voice_dictionary_remove: { plain: "Removed a voice correction" },
  freddai_soul_propose: { plain: "Proposed a new personality" },
  freddai_save_schedule: { plain: "Proposed a schedule", verb: "Proposed schedule", groupVerb: "Proposed", noun: ["schedule", "schedules"], target: a => str(a.name), detail: a => [str(a.cron), str(a.prompt)] },
  freddai_schedule_action: { plain: "Changed a schedule", make: a => ({ pause: "Paused a schedule", resume: "Resumed a schedule", run: "Ran a schedule now", delete: "Deleted a schedule" } as Record<string, string>)[str(a.action)] ?? "Changed a schedule" },
  freddai_share_preview: { plain: "Shared a preview" },
  freddai_stop_preview: { plain: "Stopped a preview" },
  freddai_list_previews: { plain: "Listed previews" },
  freddai_procedure_propose: { plain: "Proposed a procedure" },
  freddai_procedure_report: { plain: "Reported on a procedure" },
  freddai_crm_save_contact: { plain: "Saved a contact" },
  freddai_crm_add_activity: { plain: "Logged a contact activity" },
  freddai_crm_update_activity: { plain: "Updated a contact activity" },
  freddai_crm_delete_activity: { plain: "Deleted a contact activity" },
  freddai_create_board: { plain: "Created a board", verb: "Created board", target: a => str(a.title) },
  freddai_update_board: { plain: "Updated a board", verb: "Updated board", target: a => str(a.title) },
  freddai_board_action: { plain: "Ran a board action" },
  // deprecated alias: old threads and stored refresh instructions still call these
  freddai_create_page: { plain: "Created a board", verb: "Created board", target: a => str(a.title) },
  freddai_update_page: { plain: "Updated a board", verb: "Updated board", target: a => str(a.title) },
  freddai_page_action: { plain: "Ran a board action" },
  freddai_vault_fill: { plain: "Filled a form from the vault" },
  freddai_browser_open: { plain: "Opened a page in the browser" },
  freddai_handoff_request: { plain: "Requested a handoff" },
};

/** "freddai_read_thread" -> "Read thread". Used for tools nobody has written a sentence for. */
export function humanizeTool(tool: string): string {
  const words = tool.replace(/^freddai_/, "").split(/[_\s]+/).filter(Boolean).join(" ");
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Unknown action";
}

/** Read-only lookups (list / read / search / status) are shown quietly; everything else changed something. */
export function isReadActivity(tool: string): boolean {
  if (isWake(tool)) return true;
  const spec = SPECS[tool];
  return spec ? !!spec.read : /(^|_)(list|read|get|search|status|context|accounts)(_|$)/.test(tool);
}

/** Decisions of a `review_result` entry that are shown loudly (danger pill) whatever `ok` says. */
const LOUD_REVIEW = ["review_timeout", "policy_fallback_manual"];
/** Sentence for a `review_result` entry, naming the to-do (or, failing that, its thread) when resolvable. */
function reviewSentence(decision: string | undefined, args: Args | null, ctx: ActivityContext): string | null {
  const todoId = str(args?.todo);
  const title = (todoId ? str(ctx.todos?.find(t => t.id === todoId)?.title) : "") || (args ? threadOf(args, ctx) : "");
  switch (decision) {
    case "auto_accepted": return withTarget("Accepted", title, "Accepted a result");
    case "sent_back": return title ? `Sent ${quote(title)} back for more work` : "Sent a result back for more work";
    case "needs_user": return withTarget("Asked you about", title, "Asked you a question about a result");
    case "superseded": return title ? `Closed ${quote(title)} as handed over to another thread` : "Closed a stopped task as handed over to another thread";
    case "review_timeout": return title ? `Review of ${quote(title)} timed out, moved to review` : "Review timed out, moved to review";
    case "policy_fallback_manual": return "Review settings unreadable, fell back to manual review";
    default: return null;
  }
}

type Described = { sentence: string; target: string; spec?: Spec; args: Args | null };
type Loggable = Pick<ActivityEntry, "tool"> & { args_summary?: string | null; ok?: boolean; decision?: string };
function analyse(entry: Loggable, ctx: ActivityContext): Described {
  if (isWake(entry.tool)) return { sentence: entry.ok === false ? "Check-in failed" : "Checked in", target: "", args: null };
  const spec = SPECS[entry.tool];
  if (!spec) return { sentence: humanizeTool(entry.tool), target: "", args: null };
  const args = readActivityArgs(entry.args_summary);
  if (entry.tool === "review_result") { const sentence = reviewSentence(entry.decision, args, ctx); if (sentence) return { sentence, target: "", spec, args }; }
  if (!args) return { sentence: spec.plain, target: "", spec, args };
  try {
    const target = spec.target ? spec.target(args, ctx) : "";
    const sentence = spec.verb && target ? `${spec.verb} ${quote(target)}` : (spec.make?.(args, ctx) || spec.plain);
    return { sentence, target, spec, args };
  } catch { return { sentence: spec.plain, target: "", spec, args }; }
}

/** A human sentence for one log entry. Arguments that cannot be parsed or resolved simply drop the detail. */
export function describeActivity(entry: Loggable, ctx: ActivityContext = {}): string {
  return analyse(entry, ctx).sentence;
}

/** Strip case, quotes, ellipses and whitespace so "“Fix the bug…”" and "fix the bug" compare equal. */
const normalise = (s: string) => s.toLowerCase().replace(/[“”"'…]|\.{3}/g, "").replace(/\s+/g, " ").trim();
/** True when the detail adds nothing to the label (empty, or one contains the other). */
export function detailRepeatsLabel(label: string, detail: string | null | undefined): boolean {
  const d = normalise(detail ?? "");
  if (!d) return true;
  const l = normalise(label);
  return l.includes(d) || d.includes(l);
}

export type ActivityPill = { label: string; tone: DecisionTone; title: string };
const HELD_WAKE_NOTE = "Batched: recorded now and passed to Master Chief in the next combined notice, instead of waking it straight away.";
const HELD_NOTE = "Waiting for your approval. Starting work or changing automation needs a yes from you in Freddai.";
/** Plain-English explanation of an entry's decision, or "" when the decision needs none. */
export function decisionNote(entry: Pick<ActivityEntry, "decision"> & { tool?: string }): string {
  switch (entry.decision) {
    case "held": return entry.tool && isWake(entry.tool) ? HELD_WAKE_NOTE : HELD_NOTE;
    case "denied": return "You declined this proposal, so it did not run.";
    case "budget_denied": return "Blocked by your autonomy limits (allowed projects, concurrency or the daily budget).";
    case "auto_allowed": return "Ran automatically within your autonomy settings.";
    default: return "";
  }
}

/** The pill worth showing next to a row: only approvals, declines, blocks and failures. Plain successes carry no information. */
export function activityPill(entry: Pick<ActivityEntry, "decision" | "ok"> & { tool?: string; error?: string | null }): ActivityPill | null {
  if (entry.tool === "review_result" && LOUD_REVIEW.includes(entry.decision)) return { label: "Failed", tone: "danger", title: entry.error || "The review did not complete." };
  if (entry.decision === "held") return { label: entry.tool && isWake(entry.tool) ? "Batched" : "Needs approval", tone: "accent", title: decisionNote(entry) };
  if (entry.decision === "denied") return { label: "Declined", tone: "danger", title: decisionNote(entry) };
  if (entry.decision === "budget_denied") return { label: "Over limit", tone: "danger", title: [decisionNote(entry), entry.error].filter(Boolean).join(" ") };
  if (entry.ok === false) return { label: "Failed", tone: "danger", title: entry.error || "Failed with no error message." };
  return null;
}

export type ActivityRow = {
  key: string; kind: "action" | "checkin"; sentence: string; read: boolean;
  /** Entries folded into the row. */ count: number;
  /** Show "×count" after the label (identical repeats); false when the label already says how many ("Messaged 2 threads"). */ showCount: boolean;
  entry: ActivityEntry; entries: ActivityEntry[];
  /** One-line secondary text; never repeats the label. "" when none. */ snippet: string;
  /** What a grouped row covers (names), or the check-ins of a collapsed run. */ lines: string[];
  pill: ActivityPill | null;
  /** True when expanding would show something. */ expandable: boolean;
};

/** The entry's raw argument JSON, or "" when there is none worth showing. */
export const rawArgs = (e: Pick<ActivityEntry, "args_summary">) => { const t = e.args_summary?.trim(); return t && t !== "{}" ? t : ""; };
const minuteOf = (e: ActivityEntry) => { const t = Date.parse(e.at); return Number.isFinite(t) ? Math.floor(t / 60_000) : e.at; };
const isHeld = (e: ActivityEntry) => e.decision === "held";
/** A passive lookup: it did nothing to the world and nothing went wrong. */
const isQuietRead = (e: ActivityEntry) => !isWake(e.tool) && isReadActivity(e.tool) && e.ok !== false && e.decision !== "denied" && e.decision !== "held";

/** "3:39 PM" + "4:35 PM" -> "3:39–4:35 PM". */
export function timeRange(from: string, to: string): string {
  const suffix = (s: string) => /\s*[AaPp]\.?[Mm]\.?$/.exec(s)?.[0] ?? "";
  const a = activityTime(from), b = activityTime(to);
  if (!a || !b) return a || b;
  if (a === b) return a;
  const sa = suffix(a);
  return sa && sa === suffix(b) ? `${a.slice(0, -sa.length)}–${b}` : `${a}–${b}`;
}

/** Every `freddai_review_result` call also logs a generic `executed` entry; drop it when the specific `review_result` entry of the same call is present (same to-do id, or within 5 s when an id cannot be read). Failed calls have no specific entry and stay. */
function withoutDuplicateReviews(entries: ActivityEntry[]): ActivityEntry[] {
  const specific = entries.filter(e => e.tool === "review_result").map(e => ({ t: Date.parse(e.at), todo: str(readActivityArgs(e.args_summary)?.todo) }));
  if (!specific.length) return entries;
  return entries.filter(e => {
    if (e.tool !== "freddai_review_result" || e.ok === false) return true;
    const id = str(readActivityArgs(e.args_summary)?.id), t = Date.parse(e.at);
    return !specific.some(s => id && s.todo ? id === s.todo : Math.abs(t - s.t) <= 5000);
  });
}

type Group = { kind: "action" | "checkin"; entries: ActivityEntry[]; infos: Described[] };
/**
 * Newest-first entries to display rows.
 * - Routine wake-ups that led to nothing (the wake plus the passive lookups it made, and batched "held" wakes) fold into ONE
 *   check-in row per run. A wake that led to a real action (or a failure/approval) is dropped: the actions are the activity.
 * - Consecutive entries of the same tool, outcome and minute fold into one row: identical ones show "×N", different targets of a
 *   tool with a noun become "Messaged 2 threads" with the names in `lines`.
 */
export function collapseActivity(entries: readonly ActivityEntry[], ctx: ActivityContext = {}): ActivityRow[] {
  const chron = withoutDuplicateReviews([...entries].reverse());
  const n = chron.length;
  const noop = new Array<boolean>(n).fill(false), hidden = new Array<boolean>(n).fill(false), claimed = new Array<boolean>(n).fill(false);
  const owner = (e: ActivityEntry) => isWake(e.tool) && !isHeld(e) && e.ok !== false;
  for (let i = 0; i < n; i++) {
    if (!owner(chron[i])) continue;
    const members: number[] = [];
    let productive = false;
    for (let j = i + 1; j < n && !owner(chron[j]) && !(isWake(chron[j].tool) && !isHeld(chron[j])); j++) {
      const x = chron[j];
      if (isWake(x.tool) || isQuietRead(x)) { members.push(j); claimed[j] = true; } else productive = true;
    }
    for (const m of [i, ...members]) { if (productive) { if (isWake(chron[m].tool)) hidden[m] = true; } else noop[m] = true; }
  }
  chron.forEach((e, i) => { if (isWake(e.tool) && isHeld(e) && !claimed[i]) noop[i] = true; });

  const groups: Group[] = [];
  chron.forEach((entry, i) => {
    if (hidden[i]) return;
    const last = groups[groups.length - 1];
    if (noop[i]) {
      if (last?.kind === "checkin") { last.entries.push(entry); last.infos.push({ sentence: describeActivity(entry, ctx), target: "", args: null }); return; }
      groups.push({ kind: "checkin", entries: [entry], infos: [{ sentence: describeActivity(entry, ctx), target: "", args: null }] });
      return;
    }
    const info = analyse(entry, ctx);
    if (last?.kind === "action") {
      const prev = last.entries[last.entries.length - 1], pinfo = last.infos[last.infos.length - 1];
      if (prev.tool === entry.tool && prev.ok === entry.ok && prev.decision === entry.decision && minuteOf(prev) === minuteOf(entry)
        && (entry.ok !== false || prev.error === entry.error) && (pinfo.sentence === info.sentence || info.spec?.noun)) {
        last.entries.push(entry); last.infos.push(info); return;
      }
    }
    groups.push({ kind: "action", entries: [entry], infos: [info] });
  });

  const rows = groups.map((g, idx): ActivityRow => {
    const newestFirst = [...g.entries].reverse();
    const entry = newestFirst[0];
    if (g.kind === "checkin") {
      const wakes = g.entries.filter(e => isWake(e.tool)).length || 1;
      const range = timeRange(g.entries[0].at, entry.at);
      return {
        key: `checkin-${entry.at}-${idx}`, kind: "checkin", read: true, count: wakes, showCount: false, entry, entries: newestFirst,
        sentence: wakes === 1 ? "Checked in, nothing needed" : `Checked in ${wakes} times, nothing needed`,
        snippet: wakes > 1 || g.entries.length > 1 ? range : "", pill: null, expandable: true,
        lines: [...g.infos].reverse().map((info, k) => `${activityTime(newestFirst[k].at)}  ${info.sentence}`),
      };
    }
    const info = g.infos[g.infos.length - 1], spec = info.spec;
    const targets = g.infos.map(i => i.target), distinct = [...new Set(targets.filter(Boolean))];
    const folded = g.entries.length > 1 && !!spec?.noun && !(distinct.length === 1 && targets.every(Boolean));
    let sentence = info.sentence, snippet = "", lines: string[] = [];
    if (folded && spec?.noun) {
      const total = targets.every(Boolean) ? distinct.length : g.entries.length;
      sentence = `${spec.groupVerb ?? spec.verb ?? "Ran"} ${total} ${total === 1 ? spec.noun[0] : spec.noun[1]}`;
      lines = distinct.map(t => clip(t, 120));
      snippet = distinct.map(t => clip(t, 40)).join(", ");
    } else {
      const candidates = [entry.ok === false ? str(entry.error) : "", ...(info.args && spec?.detail ? spec.detail(info.args, ctx) : [])];
      snippet = candidates.find(c => !detailRepeatsLabel(sentence, c)) ?? "";
    }
    const pill = activityPill(entry);
    return {
      key: `${entry.at}-${entry.tool}-${idx}`, kind: "action", sentence, read: isReadActivity(entry.tool), count: g.entries.length,
      showCount: g.entries.length > 1 && !folded, entry, entries: newestFirst, snippet, lines, pill,
      expandable: lines.length > 0 || g.entries.length > 1 || !!pill || newestFirst.some(e => rawArgs(e) || e.ok === false),
    };
  });
  return rows.reverse();
}

export type DecisionTone = "neutral" | "accent" | "danger" | "muted";
/** The badge shown next to an entry. `executed` is neutral, `held` is the accent, `denied` red, `auto_allowed` muted. */
export function decisionBadge(entry: Pick<ActivityEntry, "decision">): { label: string; tone: DecisionTone } {
  switch (entry.decision) {
    case "executed": return { label: "Done", tone: "neutral" };
    case "held": return { label: "Waiting for you", tone: "accent" };
    case "denied": return { label: "Denied", tone: "danger" };
    case "auto_allowed": return { label: "Auto", tone: "muted" };
    default: return { label: String(entry.decision || "Unknown").replace(/_/g, " "), tone: "neutral" };
  }
}

export type ActivityFilter = "all" | "actions" | "held" | "failed";
export const ACTIVITY_FILTERS: { id: ActivityFilter; label: string }[] = [
  { id: "all", label: "All" }, { id: "actions", label: "Actions" }, { id: "held", label: "Needs approval" }, { id: "failed", label: "Failed" },
];

/** All / Actions (things that ran: executed or auto-allowed) / Needs approval (held for the owner; batched wake-ups are not) / Failed (ok === false). */
export function filterActivity(entries: readonly ActivityEntry[], filter: ActivityFilter): ActivityEntry[] {
  switch (filter) {
    case "actions": return entries.filter(e => e.ok !== false && (e.decision === "executed" || e.decision === "auto_allowed"));
    case "held": return entries.filter(e => e.decision === "held" && !isWake(e.tool));
    case "failed": return entries.filter(e => e.ok === false);
    default: return [...entries];
  }
}

const startOfDay = (t: number) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
export function dayLabel(at: number, now: number): string {
  const diff = Math.round((startOfDay(now) - startOfDay(at)) / 86_400_000);
  if (diff <= 0) return "Today";
  if (diff === 1) return "Yesterday";
  const d = new Date(at);
  return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: "numeric" } : {}) });
}

/** Newest first, grouped by local calendar day. Entries with an unparseable time go last under "Earlier". */
export function groupActivityByDay(entries: readonly ActivityEntry[], now: number): { key: string; label: string; entries: ActivityEntry[] }[] {
  const sorted = [...entries].map(e => ({ e, t: Date.parse(e.at) })).sort((a, b) => (Number.isFinite(b.t) ? b.t : -Infinity) - (Number.isFinite(a.t) ? a.t : -Infinity));
  const groups: { key: string; label: string; entries: ActivityEntry[] }[] = [];
  for (const { e, t } of sorted) {
    const valid = Number.isFinite(t);
    const key = valid ? String(startOfDay(t)) : "earlier";
    let g = groups[groups.length - 1];
    if (!g || g.key !== key) { g = { key, label: valid ? dayLabel(t, now) : "Earlier", entries: [] }; groups.push(g); }
    g.entries.push(e);
  }
  return groups;
}

export function activityTime(at: string): string {
  const t = Date.parse(at);
  return Number.isFinite(t) ? new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "";
}
