/** Load / save the Scout V6 JSON files and validate them loudly. An inbox file older than version 3 is an error, never converted here (the host migrates it at startup). */
import { isTauri } from "@tauri-apps/api/core";
import { invoke } from "@freddai/shared/agent/transport";
import { makeTemplateStep } from "./buckets/templates";
import { hashKey } from "./suggest/draft";
import { isUntouchedBucket } from "./model";
import { SCOUT_FILES } from "./types";
import { reportUiError } from "../ui-error";
import { normalizeStepModels } from "./step-models";
import type {
  Bucket, BucketStep, BucketsFile, Condition, ChecksFile, Item, ItemStatus, ItemsFile, ItemType, ScoutFileName, ScoutSettings, ScoutState, Source, SourceKind, SourcePref, SourcePrefsFile, StepKind, SuggestedBucket, Workspace,
} from "./types";
import { decodeHtmlEntities } from "./html-entities";

const ITEM_TYPES: ItemType[] = ["email", "email_draft", "slack", "event", "meeting", "todo", "code", "note", "contact", "notification"];
const ITEM_STATUSES: ItemStatus[] = ["new", "handled", "waiting", "to_check", "needs_review", "done", "ignored", "snoozed"];
const SOURCE_KINDS: SourceKind[] = ["gmail", "slack", "calendar", "meet", "zoom", "github", "discord", "linear", "notifications", "other"];
const TRIGGERS = ["new_message", "call_ends", "invite_arrives", "any"];
const FIELDS = ["from", "to", "sender", "subject_body", "source", "attachment"];
const OPS = ["is", "is_not", "is_in", "mentions", "doesnt_mention", "contains", "doesnt_contain"];
const STEP_KINDS = ["read_thread", "match_issue", "label", "draft_reply", "send", "file_ticket", "archive", "delete", "forward", "notify", "add_crm", "snooze", "log", "use_skill", "custom", "unsubscribe", "create_task", "update_note", "feed", "form_draft"];

// ---------- Validation helpers (every failure names the file and the field path) ----------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const failer = (file: string) => (path: string, why: string): never => { throw new Error(`${file}: ${path} ${why}`); };
function parseJson(file: string, raw: string): Obj {
  let data: unknown;
  try { data = JSON.parse(raw); } catch (e) { throw new Error(`${file}: invalid JSON (${e instanceof Error ? e.message : String(e)})`); }
  if (!isObj(data)) throw new Error(`${file}: top level must be an object`);
  return data;
}
function checker(file: string) {
  const fail = failer(file);
  return {
    fail,
    str: (o: Obj, k: string, path: string) => { if (typeof o[k] !== "string" || !(o[k] as string)) fail(`${path}.${k}`, "must be a non-empty string"); },
    num: (o: Obj, k: string, path: string) => { if (typeof o[k] !== "number" || !Number.isFinite(o[k])) fail(`${path}.${k}`, "must be a number (ms epoch)"); },
    bool: (o: Obj, k: string, path: string) => { if (typeof o[k] !== "boolean") fail(`${path}.${k}`, "must be true or false"); },
    oneOf: (o: Obj, k: string, list: readonly string[], path: string) => { if (typeof o[k] !== "string" || !list.includes(o[k] as string)) fail(`${path}.${k}`, `must be one of ${list.join(", ")} (got ${JSON.stringify(o[k])})`); },
    arr: (o: Obj, k: string, path: string): unknown[] => { if (!Array.isArray(o[k])) fail(`${path || "$"}.${k}`.replace("$.", ""), "must be an array"); return o[k] as unknown[]; },
    obj: (v: unknown, path: string): Obj => (isObj(v) ? v : fail(path, "must be an object")),
  };
}

/**
 * Triage sometimes records the sender only inside the email thread (`data.thread[].from`), not on the item. Take the first
 * message not sent by the mailbox owner (else the first message) so every view can show a real sender.
 */
export function senderFromThread(data: Record<string, unknown>, account?: string): { name: string; email?: string } | undefined {
  const thread = Array.isArray(data.thread) ? data.thread.filter(isObj) : [];
  const people = thread.map(m => (isObj(m.from) ? m.from : undefined)).filter((f): f is Record<string, unknown> => !!f && (typeof f.name === "string" || typeof f.email === "string"));
  const mine = (f: Record<string, unknown>) => !!account && typeof f.email === "string" && f.email.toLowerCase() === account.toLowerCase();
  const f = people.find(x => !mine(x)) ?? people[0];
  if (!f) return undefined;
  const email = typeof f.email === "string" && f.email ? f.email : undefined;
  const name = typeof f.name === "string" && f.name.trim() ? f.name.trim() : email ?? "";
  return name ? { name, ...(email ? { email } : {}) } : undefined;
}

/** An inbox item that failed validation and was left out of the parsed file (the rest of the file still loads). */
export interface SkippedItem { index: number; id?: string; message: string; /** The item exactly as it was on disk; `saveItems` writes it back so a skip never deletes data. */ raw: unknown }

export function parseItemsFile(raw: string, file: string = SCOUT_FILES.items): ItemsFile {
  return parseItemsFileDetailed(raw, file).file;
}

/** Same as `parseItemsFile`, but an invalid ITEM is dropped and reported in `skipped` instead of rejecting the whole file. Structural errors and other sections still throw. */
export function parseItemsFileDetailed(raw: string, file: string = SCOUT_FILES.items): { file: ItemsFile; skipped: SkippedItem[] } {
  const data = parseJson(file, raw);
  const c = checker(file);
  assertInboxVersion(data.version, file);
  const sources = c.arr(data, "sources", "").map((s, i) => { const o = c.obj(s, `sources[${i}]`); c.str(o, "id", `sources[${i}]`); c.oneOf(o, "kind", SOURCE_KINDS, `sources[${i}]`); c.str(o, "label", `sources[${i}]`); /* heal "Gmail · Gmail · … · a@x.com" written by older triage runs */ return { account: "", syncState: "live", paused: false, ...o, label: (o.label as string).replace(/^((\S+) · )\1+/, "$1") } as unknown as Source; });
  const workspaces = c.arr(data, "workspaces", "").map((w, i) => { const o = c.obj(w, `workspaces[${i}]`); c.str(o, "id", `workspaces[${i}]`); c.str(o, "name", `workspaces[${i}]`); return { color: "#888888", order: i, collapsed: false, ...o } as unknown as Workspace; });
  const skipped: SkippedItem[] = [];
  const parseItem = (it: unknown, i: number): Item => {
    const p = `items[${i}]`;
    const o = c.obj(it, p);
    for (const k of ["id", "sourceId", "title"]) c.str(o, k, p);
    // "" = an item of an inbox with no Freddai workspace (unassigned); only a missing or non-string id is invalid.
    if (typeof o.workspaceId !== "string") c.fail(`${p}.workspaceId`, "must be a string");
    c.oneOf(o, "type", ITEM_TYPES, p); c.oneOf(o, "status", ITEM_STATUSES, p); c.num(o, "receivedAt", p);
    if (o.lane !== undefined) c.oneOf(o, "lane", ["focus", "backlog"], p);
    const d = c.obj(o.data, `${p}.data`);
    if (typeof d.kind !== "string") c.fail(`${p}.data.kind`, "must be a string");
    if (o.externalThreadId !== undefined && typeof o.externalThreadId !== "string") c.fail(`${p}.externalThreadId`, "must be a string");
    if (o.proposalId !== undefined && typeof o.proposalId !== "string") c.fail(`${p}.proposalId`, "must be a string");
    if (o.labels !== undefined && !(Array.isArray(o.labels) && o.labels.every(l => typeof l === "string"))) c.fail(`${p}.labels`, "must be an array of strings");
    const from = isObj(o.from) ? o.from : senderFromThread(d, typeof d.account === "string" ? d.account : undefined);
    // Triage may omit the Gmail ids; the item id ends with the message id ("gmail:<account>:<hex>"). Without it the full-thread
    // reader cannot fetch the conversation.
    const idTail = typeof o.id === "string" ? /^gmail:[^:]+:([0-9a-f]{8,})$/i.exec(o.id)?.[1] : undefined;
    const firstMsg = Array.isArray(d.thread) ? d.thread.find(m => isObj(m) && typeof m.id === "string" && /^[0-9a-f]{8,}$/i.test(m.id)) : undefined;
    const externalId = typeof o.externalId === "string" && o.externalId ? undefined : idTail ?? (isObj(firstMsg) ? (firstMsg.id as string) : undefined);
    // Gmail snippets/subjects arrive HTML-escaped; decode once here so the triage prompt and UI get clean text.
    const dec = (v: unknown) => (typeof v === "string" ? decodeHtmlEntities(v) : v);
    const decFrom = (f: unknown) => (isObj(f) && typeof f.name === "string" ? { ...f, name: decodeHtmlEntities(f.name) } : f);
    const decThread = (t: unknown) => (Array.isArray(t) ? t.map(m => (isObj(m) ? { ...m, ...(typeof m.body === "string" ? { body: decodeHtmlEntities(m.body) } : {}), ...(m.from !== undefined ? { from: decFrom(m.from) } : {}) } : m)) : t);
    // `projectId` was removed in inbox version 3; a stray one is dropped so it is never written back.
    const { projectId: _projectId, ...own } = o;
    const cleaned = { ...own, title: dec(o.title), ...(o.preview !== undefined ? { preview: dec(o.preview) } : {}), data: d.kind === "email" && d.thread !== undefined ? { ...d, thread: decThread(d.thread) } : o.data };
    return { lane: "focus", followThrough: false, pinned: false, ...cleaned, ...(from ? { from: decFrom(from) } : {}), ...(externalId ? { externalId } : {}) } as unknown as Item;
  };
  const rawItems = c.arr(data, "items", "");
  const items: Item[] = [];
  rawItems.forEach((it, i) => {
    try { items.push(parseItem(it, i)); } catch (e) {
      const message = (e instanceof Error ? e.message : String(e)).replace(`${file}: `, "");
      skipped.push({ index: i, ...(isObj(it) && typeof it.id === "string" ? { id: it.id } : {}), message, raw: it });
    }
  });
  const unreadable = data.unreadable === undefined ? undefined : c.arr(data, "unreadable", "").map((u, i) => { const o = c.obj(u, `unreadable[${i}]`); c.str(o, "sourceId", `unreadable[${i}]`); c.str(o, "error", `unreadable[${i}]`); return { sourceId: o.sourceId as string, error: o.error as string }; });
  const suggestedBuckets = data.suggestedBuckets === undefined ? undefined : parseSuggestedBuckets(c.arr(data, "suggestedBuckets", ""), new Set(rawItems.flatMap(r => (isObj(r) && typeof r.id === "string" ? [r.id] : []))), c);
  return { file: { version: 3, generated: typeof data.generated === "number" ? data.generated : 0, lastSyncedAt: typeof data.lastSyncedAt === "number" ? data.lastSyncedAt : undefined, sources, workspaces, items, ...(unreadable ? { unreadable } : {}), ...(suggestedBuckets ? { suggestedBuckets } : {}) }, skipped };
}

/** Step kinds a triage run may put in a suggested bucket (docs/scout-mail-actions.md). */
export const SUGGESTED_STEP_KINDS: StepKind[] = ["archive", "label", "unsubscribe", "draft_reply", "read_thread", "create_task", "notify", "log", "update_note", "feed"];

/** Same limits as the host's write_inbox validation; every failure names the field path. */
function parseSuggestedBuckets(list: unknown[], itemIds: Set<string>, c: ReturnType<typeof checker>): SuggestedBucket[] {
  if (list.length > 5) c.fail("suggestedBuckets", `must have at most 5 entries (got ${list.length})`);
  const text = (o: Obj, k: string, p: string, min: number, max: number): string => {
    const v = o[k];
    if (typeof v !== "string" || v.trim().length < min || v.length > max) c.fail(`${p}.${k}`, min ? `must be a string of ${min}..${max} characters` : `must be a string of at most ${max} characters`);
    return v as string;
  };
  return list.map((raw, i) => {
    const p = `suggestedBuckets[${i}]`;
    const o = c.obj(raw, p);
    const name = text(o, "name", p, 1, 80);
    const code = o.code;
    if (typeof code !== "string" || code.length !== 2) c.fail(`${p}.code`, `must be 2 characters (got ${JSON.stringify(code)})`);
    const summary = text(o, "summary", p, 0, 300);
    const why = text(o, "why", p, 0, 300);
    const conds = c.arr(o, "conditions", p);
    if (conds.length > 5) c.fail(`${p}.conditions`, "must have at most 5 entries");
    const conditions = conds.map((r, j): Condition => {
      const rp = `${p}.conditions[${j}]`;
      const ro = c.obj(r, rp);
      c.oneOf(ro, "field", FIELDS, rp); c.oneOf(ro, "op", OPS, rp);
      if (typeof ro.value !== "string") c.fail(`${rp}.value`, "must be a string");
      return { id: typeof ro.id === "string" && ro.id ? ro.id : "", field: ro.field as Condition["field"], op: ro.op as Condition["op"], value: ro.value as string };
    });
    if (o.match !== undefined) c.oneOf(o, "match", ["all", "any"], p);
    const match = (o.match as "all" | "any" | undefined) ?? (conditions.length > 1 ? "any" : "all");
    const rawSteps = c.arr(o, "steps", p);
    if (rawSteps.length > 5) c.fail(`${p}.steps`, "must have at most 5 entries");
    const steps = rawSteps.map((st, j): BucketStep => {
      const sp = `${p}.steps[${j}]`;
      const so = c.obj(st, sp);
      c.oneOf(so, "kind", SUGGESTED_STEP_KINDS, sp);
      if (so.label !== undefined && typeof so.label !== "string") c.fail(`${sp}.label`, "must be a string");
      if (so.detail !== undefined && typeof so.detail !== "string") c.fail(`${sp}.detail`, "must be a string");
      for (const f of ["noteTitle", "noteWorkspaceId"] as const) if (so[f] !== undefined && typeof so[f] !== "string") c.fail(`${sp}.${f}`, "must be a string");
      return { id: typeof so.id === "string" ? so.id : "", kind: so.kind as StepKind, label: (so.label as string | undefined) ?? "", ...(so.detail ? { detail: so.detail as string } : {}), ...(so.noteTitle ? { noteTitle: so.noteTitle as string } : {}), ...(so.noteWorkspaceId ? { noteWorkspaceId: so.noteWorkspaceId as string } : {}) };
    });
    const ids = c.arr(o, "matchedItemIds", p);
    if (ids.length > 50) c.fail(`${p}.matchedItemIds`, "must have at most 50 entries");
    const matchedItemIds = ids.map((id, j) => {
      if (typeof id !== "string" || !itemIds.has(id)) c.fail(`${p}.matchedItemIds[${j}]`, `must be the id of an item in this file (got ${JSON.stringify(id)})`);
      return id as string;
    });
    return { name, code: code as string, summary, why, match, conditions, steps, matchedItemIds };
  });
}

/** Id a suggested bucket gets in scout-buckets.json: same hash helper the suggestion miner uses, over the trimmed lower-cased name. */
export const suggestedBucketId = (name: string): string => `sug-${hashKey(name.trim().toLowerCase())}`;

/**
 * Turns the triage run's `suggestedBuckets` into pending suggested buckets. Pure. Skips any whose id already exists in
 * any state (pending, approved, dismissed), so a dismissed suggestion is never recreated. Returns the same file when nothing was added.
 */
export function mergeSuggestedBuckets(file: BucketsFile, suggested: SuggestedBucket[] | undefined, now: number): { file: BucketsFile; added: string[] } {
  if (!suggested?.length) return { file, added: [] };
  const have = new Set(file.buckets.map(b => b.id));
  let priority = file.buckets.reduce((m, b) => Math.max(m, b.priority), -1) + 1;
  const added: Bucket[] = [];
  for (const s of suggested) {
    const id = suggestedBucketId(s.name);
    if (have.has(id)) continue;
    have.add(id);
    const steps = s.steps.map((st, i) => makeTemplateStep(id, i, { ...st, id: "" }));
    added.push({
      id, name: s.name, code: s.code.toUpperCase(), ...(s.why ? { description: s.why } : {}), workspaceId: null, enabled: false, priority: priority++, trigger: "new_message", sourceIds: [],
      conditions: { match: s.match, rules: s.conditions.map((r, i) => ({ ...r, id: `${id}-c${i + 1}` })) },
      steps, stopIf: [], followThrough: false, createdAt: now, updatedAt: now,
      suggested: true,
      suggestion: { pattern: s.name, summary: s.summary, matchedItemIds: s.matchedItemIds, detectedAt: new Date(now).toISOString(), windowDays: 7, status: "pending" },
      examples: { positive: [...s.matchedItemIds], negative: [] },
      catches: { summary: s.summary },
      doText: steps.map(x => x.label).join(", then "),
    });
  }
  return added.length ? { file: { ...file, buckets: [...file.buckets, ...added] }, added: added.map(b => b.id) } : { file, added: [] };
}

/**
 * Repairs `examples` in place on a freshly parsed bucket object: `null` becomes absent, a non-array `positive`/`negative` becomes `[]`, a non-array `archived` is dropped.
 * Idempotent; well-formed data keeps its identity. Returns true only for REAL damage (non-object `examples`, non-array `positive`/`negative`, `archived` that is neither array nor null/undefined).
 * `examples: null` and `archived: null`/missing are benign (the real data has `archived: null` almost everywhere): tidied silently, not reported. The host once wrote `{positive:null,negative:null,archived:null}` (serde_json IndexMut on null).
 */
export function normalizeBucketExamples(o: Record<string, unknown>): boolean {
  if (!("examples" in o)) return false;
  const ex = o.examples;
  if (ex === null || ex === undefined) { delete o.examples; return false; }
  if (typeof ex !== "object" || Array.isArray(ex)) { delete o.examples; return true; }
  const e = ex as Record<string, unknown>;
  let damaged = false;
  for (const k of ["positive", "negative"]) if (!Array.isArray(e[k])) { e[k] = []; damaged = true; }
  if ("archived" in e && !Array.isArray(e.archived)) { if (e.archived !== null && e.archived !== undefined) damaged = true; delete e.archived; }
  return damaged;
}

const reportedExampleDamage = new Set<string>();
/** Test-only: forget which damage signatures were already reported this session. */
export function resetReportedExampleDamageForTests(): void { reportedExampleDamage.clear(); }

export function parseBucketsFile(raw: string, file: string = SCOUT_FILES.buckets): BucketsFile {
  const data = parseJson(file, raw);
  const c = checker(file);
  assertBucketsVersion(data.version, file);
  const repairedExamples: string[] = [];
  const buckets = c.arr(data, "buckets", "").map((b, i) => {
    const p = `buckets[${i}]`;
    const o = c.obj(b, p);
    if (normalizeBucketExamples(o)) repairedExamples.push(typeof o.id === "string" ? o.id : p);
    if ("projectId" in o) staleField(file, `${p}.projectId`);
    if (Array.isArray(o.sourceIds) && o.sourceIds.length > 1) {
      const message = `${p}.sourceIds: a bucket belongs to exactly one inbox (got ${o.sourceIds.length})`;
      console.error("[scout.load]", JSON.stringify({ event: "scout.bucket.multi_inbox", file, bucketId: o.id, sourceIds: o.sourceIds, message }));
      c.fail(`${p}.sourceIds`, `a bucket belongs to exactly one inbox (got ${o.sourceIds.length}); the host migration should have split it`);
    }
    c.str(o, "id", p); c.str(o, "name", p); c.str(o, "code", p); c.bool(o, "enabled", p); c.num(o, "priority", p); c.oneOf(o, "trigger", TRIGGERS, p);
    const cond = c.obj(o.conditions, `${p}.conditions`);
    c.oneOf(cond, "match", ["all", "any"], `${p}.conditions`);
    c.arr(cond, "rules", `${p}.conditions`).forEach((r, j) => { const ro = c.obj(r, `${p}.conditions.rules[${j}]`); c.str(ro, "id", `${p}.conditions.rules[${j}]`); c.oneOf(ro, "field", FIELDS, `${p}.conditions.rules[${j}]`); c.oneOf(ro, "op", OPS, `${p}.conditions.rules[${j}]`); if (typeof ro.value !== "string") c.fail(`${p}.conditions.rules[${j}].value`, "must be a string"); });
    c.arr(o, "steps", p).forEach((s, j) => { const so = c.obj(s, `${p}.steps[${j}]`); if ("noteProjectId" in so) staleField(file, `${p}.steps[${j}].noteProjectId`); c.str(so, "id", `${p}.steps[${j}]`); c.oneOf(so, "kind", STEP_KINDS, `${p}.steps[${j}]`); c.str(so, "label", `${p}.steps[${j}]`); if (so.kind === "form_draft" && !(typeof so.skillName === "string" && so.skillName.trim())) c.fail(`${p}.steps[${j}].skillName`, "a form_draft step needs a non-empty skillName"); for (const f of ["noteTitle", "noteWorkspaceId"]) if (so[f] !== undefined && typeof so[f] !== "string") c.fail(`${p}.steps[${j}].${f}`, "must be a string"); if (so.snoozeRule !== undefined) c.oneOf(so, "snoozeRule", ["later_today", "tomorrow_morning", "next_week", "at"], `${p}.steps[${j}]`); if (so.snoozeAt !== undefined) c.num(so, "snoozeAt", `${p}.steps[${j}]`); if (so.recipients !== undefined && !(Array.isArray(so.recipients) && so.recipients.every(r => typeof r === "string"))) c.fail(`${p}.steps[${j}].recipients`, "must be an array of strings"); const models = normalizeStepModels(so.models); if (models) so.models = models; else delete so.models; });
    if (o.onlyAfterRead !== undefined) c.bool(o, "onlyAfterRead", p);
    return { workspaceId: null, sourceIds: [], stopIf: [], followThrough: false, onlyAfterRead: false, createdAt: 0, updatedAt: 0, ...o } as unknown as Bucket;
  });
  const damageKey = `${file}:${[...repairedExamples].sort().join(",")}`;
  if (repairedExamples.length && !reportedExampleDamage.has(damageKey)) {
    reportedExampleDamage.add(damageKey);
    reportUiError("scout.buckets.malformed_examples", new Error("bucket examples had non-array lists"), { file, bucketIds: repairedExamples });
  }
  const rulesLearned = (Array.isArray(data.rulesLearned) ? data.rulesLearned : []).map((r, i) => { const o = c.obj(r, `rulesLearned[${i}]`); c.str(o, "id", `rulesLearned[${i}]`); c.str(o, "bucketId", `rulesLearned[${i}]`); return { undone: false, createdAt: 0, ...o } as unknown as BucketsFile["rulesLearned"][number]; });
  let settings: ScoutSettings | undefined;
  if (data.settings !== undefined) {
    const o = c.obj(data.settings, "settings");
    if (o.suggestLastRunAt !== undefined) c.num(o, "suggestLastRunAt", "settings");
    settings = { ...(typeof o.suggestionModel === "string" ? { suggestionModel: o.suggestionModel } : {}), ...(typeof o.openrouterModel === "string" ? { openrouterModel: o.openrouterModel } : {}), ...(typeof o.classifierModel === "string" ? { classifierModel: o.classifierModel } : {}), ...(o.suggestLastRunAt !== undefined ? { suggestLastRunAt: o.suggestLastRunAt as number } : {}) };
  }
  return { version: BUCKETS_VERSION, buckets, rulesLearned, ...(settings ? { settings } : {}) };
}

export function parseSourcePrefsFile(raw: string, file: string = SCOUT_FILES.prefs): SourcePrefsFile {
  const data = parseJson(file, raw);
  const c = checker(file);
  if (data.version !== 1) c.fail("version", `must be 1 (got ${JSON.stringify(data.version)})`);
  const src = c.obj(data.sources, "sources");
  const sources: Record<string, SourcePref> = {};
  for (const [id, v] of Object.entries(src)) {
    const p = `sources.${id}`;
    const o = c.obj(v, p);
    if ("defaultWorkspaceId" in o) staleField(file, `${p}.defaultWorkspaceId`);
    if (o.paused !== undefined) c.bool(o, "paused", p);
    if (o.removed !== undefined) c.bool(o, "removed", p);
    if (o.added !== undefined) c.bool(o, "added", p);
    if (o.workspaceId !== undefined && typeof o.workspaceId !== "string") c.fail(`${p}.workspaceId`, "must be a string");
    if (o.projectId !== undefined && typeof o.projectId !== "string") c.fail(`${p}.projectId`, "must be a string");
    if (o.nickname !== undefined && typeof o.nickname !== "string") c.fail(`${p}.nickname`, "must be a string");
    sources[id] = { ...(o.paused !== undefined ? { paused: o.paused as boolean } : {}), ...(o.removed !== undefined ? { removed: o.removed as boolean } : {}), ...(o.added !== undefined ? { added: o.added as boolean } : {}), ...(o.workspaceId !== undefined ? { workspaceId: o.workspaceId as string } : {}), ...(o.projectId !== undefined ? { projectId: o.projectId as string } : {}), ...(o.nickname !== undefined ? { nickname: o.nickname as string } : {}) };
  }
  return { version: 1, sources };
}

/** Overlay the user's source choices on the sources a triage run wrote. Pure; ids without a source are ignored (the file keeps them). */
export function applySourcePrefs(sources: Source[], prefs: SourcePrefsFile): Source[] {
  return sources.map(s => {
    const p = prefs.sources[s.id];
    if (!p) return s;
    const out: Source = { ...s };
    if (p.paused !== undefined) out.paused = p.paused;
    if (p.removed !== undefined) out.removed = p.removed;
    if (p.added !== undefined) out.added = p.added;
    if (p.workspaceId !== undefined) out.workspaceId = p.workspaceId || undefined;
    if (p.projectId !== undefined) out.projectId = p.projectId || undefined;
    if (p.nickname !== undefined) out.nickname = p.nickname.trim() || undefined;
    return out;
  });
}

/** The prefs implied by the current sources, merged over `existing` so entries for vanished sources survive. Pure. */
export function deriveSourcePrefs(sources: Source[], existing: SourcePrefsFile): SourcePrefsFile {
  // An empty-string workspaceId (written by older builds) means unassigned; it is never written back.
  const out: Record<string, SourcePref> = Object.fromEntries(Object.entries(existing.sources).map(([id, p]) => { const { workspaceId, projectId, ...rest } = p; return [id, { ...rest, ...(workspaceId ? { workspaceId } : {}), ...(projectId ? { projectId } : {}) }]; }));
  for (const s of sources) out[s.id] = { paused: !!s.paused, ...(s.removed ? { removed: true } : {}), ...(s.added !== undefined ? { added: s.added } : {}), ...(s.workspaceId ? { workspaceId: s.workspaceId } : {}), ...(s.projectId ? { projectId: s.projectId } : {}), ...(s.nickname || existing.sources[s.id]?.nickname ? { nickname: s.nickname ?? "" } : {}) };
  return { version: 1, sources: out };
}

export function parseChecksFile(raw: string, file: string = SCOUT_FILES.checks): ChecksFile {
  const data = parseJson(file, raw);
  const c = checker(file);
  if (data.version !== 1) c.fail("version", `must be 1 (got ${JSON.stringify(data.version)})`);
  const checks = c.arr(data, "checks", "").map((x, i) => {
    const p = `checks[${i}]`;
    const o = c.obj(x, p);
    c.str(o, "id", p); c.num(o, "startedAt", p); c.num(o, "since", p); c.obj(o.counts, `${p}.counts`);
    return { decisions: [], rulesLearned: [], ...o } as unknown as ChecksFile["checks"][number];
  });
  return { version: 1, checks };
}

// ---------- Inbox version check ----------

/** A field removed by the project-less data model. Finding one in buckets or prefs means the host migration did not run: fail loudly rather than write it back. */
const staleField = (file: string, path: string): never => { throw new Error(`${file}: ${path} was removed from Scout data. Scout data has not been migrated: restart Scout; if this persists the migration failed — check the log.`); };

/** The inbox file version this build reads. Older files are migrated by the host at startup, never here. */
export const INBOX_VERSION = 3;
/** Thrown for an inbox file the host has not migrated yet. `wrap` passes it through unprefixed so the message reads as written. */
export class InboxNotMigratedError extends Error {
  constructor(public readonly version: number) {
    super(`Scout data has not been migrated (inbox version ${version}). Restart Scout; if this persists the migration failed — check the log.`);
    this.name = "InboxNotMigratedError";
  }
}
/** The buckets file version this build reads and writes (2 = no `projectId` / `noteProjectId`). Version 1 is migrated by the host at startup, never here. */
export const BUCKETS_VERSION = 2;
function assertBucketsVersion(version: unknown, file: string): void {
  if (version === BUCKETS_VERSION) return;
  if (version === 1) {
    console.error("[scout.buckets]", JSON.stringify({ event: "scout.buckets.not_migrated", file, version }));
    throw new Error(`${file}: Scout data has not been migrated (buckets version 1). Restart Scout; if this persists the migration failed — check the log.`);
  }
  throw new Error(`${file}: version must be ${BUCKETS_VERSION} (got ${JSON.stringify(version)})`);
}
function assertInboxVersion(version: unknown, file: string): void {
  if (version === INBOX_VERSION) return;
  if (typeof version === "number" && Number.isInteger(version) && version >= 1 && version < INBOX_VERSION) {
    console.error("[scout.inbox]", JSON.stringify({ event: "scout.inbox.not_migrated", file, version }));
    throw new InboxNotMigratedError(version);
  }
  throw new Error(`${file}: version must be ${INBOX_VERSION} (got ${JSON.stringify(version)})`);
}

// ---------- IO ----------

/** The host returns a JSON string (an object is accepted too). */
async function readFile(name: ScoutFileName | "scout-mail-preview.json"): Promise<string | null> {
  const res = await invoke<unknown>("scout_file_read", { name });
  const v = typeof res === "string" ? JSON.parse(res) as unknown : res;
  if (!isObj(v)) throw new Error(`${name}: the host returned an unexpected result`);
  return v.exists === true && typeof v.content === "string" ? v.content : null;
}
export async function readMailPreview(): Promise<Record<string, { at: number; rows: { id: string; subject: string; preview: string }[] }>> {
  const raw = await readFile("scout-mail-preview.json");
  return raw ? JSON.parse(raw) : {};
}
const wrap = <T,>(file: string, fn: () => T): T => { try { return fn(); } catch (e) { if (e instanceof InboxNotMigratedError) throw e; const m = e instanceof Error ? e.message : String(e); throw new Error(m.startsWith(file) ? m : `${file}: ${m}`); } };

/** A fresh installation starts empty. Invalid saved data still reports its file and field. */
export async function loadScoutState(): Promise<ScoutState> {
  const emptyItems: ItemsFile = { version: INBOX_VERSION, generated: Date.now(), sources: [], workspaces: [], items: [] };
  if (!isTauri()) return { items: emptyItems, buckets: { version: BUCKETS_VERSION, buckets: [], rulesLearned: [] }, checks: { version: 1, checks: [] }, sample: false };
  const inboxRaw = await readFile(SCOUT_FILES.items);
  const parsedItems = inboxRaw == null ? { file: emptyItems, skipped: [] } : wrap(SCOUT_FILES.items, () => parseItemsFileDetailed(inboxRaw));
  const items = parsedItems.file;
  if (parsedItems.skipped.length) console.warn("[scout.inbox]", JSON.stringify({ event: "scout.inbox.items_skipped", file: SCOUT_FILES.items, count: parsedItems.skipped.length, problems: parsedItems.skipped.map(({ raw: _raw, ...p }) => p) }));
  const bucketsRaw = await readFile(SCOUT_FILES.buckets);
  const parsedBuckets: BucketsFile = bucketsRaw != null ? wrap(SCOUT_FILES.buckets, () => parseBucketsFile(bucketsRaw)) : { version: BUCKETS_VERSION, buckets: [], rulesLearned: [] };
  const merged = mergeSuggestedBuckets(parsedBuckets, items.suggestedBuckets, Date.now());
  // Persisted at once so a pending suggestion survives the next triage run rewriting scout-inbox.json.
  if (merged.added.length) await saveBuckets(merged.file);
  const buckets = merged.file;
  const checksRaw = await readFile(SCOUT_FILES.checks);
  const checks = checksRaw != null ? wrap(SCOUT_FILES.checks, () => parseChecksFile(checksRaw)) : { version: 1 as const, checks: [] };
  const prefsRaw = await readFile(SCOUT_FILES.prefs);
  if (prefsRaw != null) { const prefs = wrap(SCOUT_FILES.prefs, () => parseSourcePrefsFile(prefsRaw)); items.sources = applySourcePrefs(items.sources, prefs); }
  return { items: clearUntouchedOwners(items, buckets), buckets, checks, sample: false, ...(inboxRaw == null ? { inboxMissing: true } : {}), ...(parsedItems.skipped.length ? { skipped: parsedItems.skipped } : {}) };
}

/**
 * One-time repair on load: an earlier triage run routed every unsorted email to an untouched "New bucket" (no description, conditions or examples).
 * An item owned by such a bucket was never really matched, so it goes back to "no bucket". The file is rewritten the next time items change.
 */
export function clearUntouchedOwners(items: ItemsFile, buckets: BucketsFile): ItemsFile {
  const empty = new Set(buckets.buckets.filter(isUntouchedBucket).map(b => b.id));
  if (!empty.size || !items.items.some(i => i.ownerBucketId && empty.has(i.ownerBucketId))) return items;
  return {
    ...items,
    items: items.items.map(i => {
      if (!i.ownerBucketId || !empty.has(i.ownerBucketId)) return i;
      const { ownerBucketId: _o, ...rest } = i;
      return { ...rest, alsoFits: undefined, confidence: undefined, reasoning: undefined, run: i.run?.bucketId === i.ownerBucketId ? undefined : i.run };
    }),
  };
}

async function save(name: ScoutFileName, file: unknown): Promise<void> {
  if (!isTauri()) return;
  await invoke("scout_file_write", { name, content: JSON.stringify(file, null, 2) });
}
/** Skipped (invalid) items are appended back unchanged so load-then-save never deletes them from scout-inbox.json. Writes via `scout_file_write`, not the host's `write_inbox` validator. */
/** A skipped item is written back as it was, minus the removed `projectId` (inbox version 3 has no projects). */
const withoutProjectId = (raw: unknown): unknown => { if (!isObj(raw) || !("projectId" in raw)) return raw; const { projectId: _p, ...rest } = raw; return rest; };
const tlKey = (t: unknown) => isObj(t) ? `${String(t.at)}|${String(t.label)}|${String(t.detail ?? "")}` : JSON.stringify(t);
/**
 * Host-owned fields of an item (autoRun, proposalId, labels, host timeline lines, and the status the host set when it ran an approval) must survive an app save:
 * the host patches scout-inbox.json after executing a proposal while the app still holds its older copy. The app never writes autoRun / proposalId itself,
 * so a value on disk wins; timeline is the union by (at, label, detail); labels on disk win (the host strips INBOX / UNREAD); a status the host changed alongside a new autoRun wins.
 * Each item whose disk status or autoRun presence differs from memory is returned in `drift` so the caller can log it.
 */
export function mergeHostItemFields(file: ItemsFile, diskRaw: string | null): { file: ItemsFile; drift: { id: string; memStatus: string; diskStatus: unknown; memAutoRun: boolean; diskAutoRun: boolean }[] } {
  const drift: { id: string; memStatus: string; diskStatus: unknown; memAutoRun: boolean; diskAutoRun: boolean }[] = [];
  if (!diskRaw) return { file, drift };
  const disk = JSON.parse(diskRaw) as unknown;
  if (!isObj(disk) || !Array.isArray(disk.items)) return { file, drift };
  const byId = new Map<string, Record<string, unknown>>();
  for (const d of disk.items) if (isObj(d) && typeof d.id === "string") byId.set(d.id, d);
  const items = file.items.map(it => {
    const d = byId.get(it.id);
    if (!d) return it;
    const diskAuto = d.autoRun != null;
    const memAuto = it.autoRun != null;
    if (d.status !== it.status || diskAuto !== memAuto) drift.push({ id: it.id, memStatus: it.status, diskStatus: d.status, memAutoRun: memAuto, diskAutoRun: diskAuto });
    const out: Record<string, unknown> = { ...it };
    if (diskAuto) { out.autoRun = d.autoRun; if (typeof d.status === "string" && d.status !== it.status) out.status = d.status; }
    if (typeof d.proposalId === "string") out.proposalId = d.proposalId;
    if (Array.isArray(d.labels)) out.labels = d.labels;
    if (Array.isArray(d.timeline)) {
      const seen = new Set<string>();
      const all = [...(it.timeline ?? []), ...d.timeline].filter(t => { const k = tlKey(t); if (seen.has(k)) return false; seen.add(k); return true; });
      out.timeline = all.sort((a, b) => (isObj(a) && isObj(b) ? Number(a.at) - Number(b.at) : 0));
    }
    return out as unknown as Item;
  });
  return { file: { ...file, items }, drift };
}
export async function saveItems(file: ItemsFile, skipped?: readonly SkippedItem[]): Promise<void> {
  if (!isTauri()) return;
  let merged = file;
  try {
    const m = mergeHostItemFields(file, await readFile(SCOUT_FILES.items));
    merged = m.file;
    if (m.drift.length) console.warn("[scout.save]", JSON.stringify({ event: "scout.save.host_drift", file: SCOUT_FILES.items, count: m.drift.length, items: m.drift.slice(0, 20) }));
  } catch (e) {
    // Unreadable disk copy: still save (the user's edit must not be lost), but say so.
    console.error("[scout.save]", JSON.stringify({ event: "scout.save.host_merge_failed", file: SCOUT_FILES.items, message: e instanceof Error ? e.message : String(e) }));
  }
  return save(SCOUT_FILES.items, skipped?.length ? { ...merged, items: [...merged.items, ...skipped.map(s => withoutProjectId(s.raw))] } : merged);
}
export const saveBuckets = (file: BucketsFile) => save(SCOUT_FILES.buckets, file);
/** Persist the user's source choices; writes only when the derived file differs from what is on disk. */
export async function saveSourcePrefs(sources: Source[]): Promise<void> {
  if (!isTauri()) return;
  const raw = await readFile(SCOUT_FILES.prefs);
  const existing = raw != null ? wrap(SCOUT_FILES.prefs, () => parseSourcePrefsFile(raw)) : { version: 1 as const, sources: {} };
  const next = deriveSourcePrefs(sources, existing);
  if (JSON.stringify(next) === JSON.stringify(existing)) return;
  await save(SCOUT_FILES.prefs, next);
}
export const saveChecks = (file: ChecksFile) => save(SCOUT_FILES.checks, file);
