/**
 * Archived Gmail mail for "Show archived mail" in the Inflow. Rows come from the host's read-only `scout_list_archived`
 * (core: crates/core/src/scout_mail.rs `list_archived`). They are never written to the Inflow item store: the only place
 * they live is `Bucket.examples.archived`, as snapshots used to teach a bucket what belongs to it.
 */
import { scoutInvoke as invoke } from "../scout-invoke";
import type { ArchivedExample, Item } from "../types";

export interface ArchivedRow { messageId: string; threadId: string; account: string; from: string; subject: string; snippet: string; date: number }
export interface ArchivedPage { rows: ArchivedRow[]; errors?: { account: string; message: string }[]; nextPageToken?: string }
export interface ArchivedQuery { accounts?: string[]; query?: string; pageToken?: string; pageSize?: number }
export type ListArchived = (q: ArchivedQuery) => Promise<ArchivedPage>;

export const listArchivedMail: ListArchived = q => invoke<ArchivedPage>("scout_list_archived", { params: { accounts: q.accounts, query: q.query, pageToken: q.pageToken, pageSize: q.pageSize ?? 25 } });

/** Host result of `scout_mail_archive`: which Gmail ids left the inbox and which did not (`failed[].error` is the provider text). Absent on a host that predates per-message results. */
export interface ArchiveResult { archived?: string[]; failed?: { id: string; error: string }[] }
export type ArchiveMail = (account: string, messageIds: string[]) => Promise<ArchiveResult | undefined | void>;
/** Archives Gmail messages (removes INBOX) through the host's `scout_mail_archive`. A fresh request id per call; the host rejects a missing one. */
export const archiveMail: ArchiveMail = (account, messageIds) => invoke<ArchiveResult>("scout_mail_archive", { params: { account, message_ids: messageIds, request_id: `archive-${crypto.randomUUID()}` } });
/** Host result of `scout_mail_mark_read`: which Gmail ids were changed (`done`) and which were not. `label_patch_error` is set when Gmail changed but the local item labels could not be updated. */
export interface MarkReadResult { done?: string[]; failed?: { id: string; error: string }[]; label_patch_error?: string }
export type MarkReadMail = (account: string, messageIds: string[], archive: boolean) => Promise<MarkReadResult | undefined | void>;
/** Marks Gmail messages read (removes UNREAD), and with `archive` also archives them (removes INBOX; they stay in All Mail), through the host's `scout_mail_mark_read`. A fresh request id per call. */
export const markReadMail: MarkReadMail = (account, messageIds, archive) => invoke<MarkReadResult>("scout_mail_mark_read", { params: { account, message_ids: messageIds, archive, request_id: `mark-read-${crypto.randomUUID()}` } });
/** Host strings are shown verbatim, except an older host that does not know the command yet. `what` names the action in that restart hint. */
export function archiveErrorText(e: unknown, what = "Archive"): string {
  const raw = typeof e === "string" ? e : e instanceof Error ? e.message : (() => { try { return JSON.stringify(e); } catch { return String(e); } })();
  return /Unknown host command/i.test(raw) ? `Restart Scout to enable ${what}.` : raw;
}

/** Thrown host strings are shown verbatim, except an older host that does not know the command yet. */
export function archivedErrorText(e: unknown): string {
  const raw = typeof e === "string" ? e : e instanceof Error ? e.message : (() => { try { return JSON.stringify(e); } catch { return String(e); } })();
  return /Unknown host command/i.test(raw) ? "Restart Scout to enable archive search." : raw;
}

/** "Name <a@b.c>" (or a bare address) as name and email. */
export function parseSender(from: string): { name: string; email: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(from);
  if (m) return { name: m[1]!.trim(), email: m[2]!.trim() };
  const bare = from.trim();
  return bare.includes("@") ? { name: "", email: bare } : { name: bare, email: "" };
}
export const archivedSender = (a: { from: string }): string => { const s = parseSender(a.from); return s.name || s.email || "Unknown sender"; };

export const toArchivedExample = (r: ArchivedRow, addedAt: number): ArchivedExample => ({ messageId: r.messageId, threadId: r.threadId, account: r.account, from: r.from, subject: r.subject, snippet: r.snippet, date: r.date, addedAt });

/** Minimal Item look-alikes so name and condition suggestions can read archived snapshots. Never stored. */
export const archivedAsItems = (list: ArchivedExample[]): Item[] =>
  list.map(a => { const s = parseSender(a.from); return { id: `archived:${a.messageId}`, title: a.subject, from: { name: s.name, email: s.email }, receivedAt: a.date } as unknown as Item; });
