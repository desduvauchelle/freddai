import { scoutInvoke as invoke } from "../scout-invoke";
import { decodeHtmlEntities } from "../html-entities";

export interface MailAddress { name?: string; email: string }
export interface MailAttachment { id: string; name: string; mime?: string; size?: number }
export interface MailMessage {
  id: string;
  thread_id: string;
  from: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  bcc: MailAddress[];
  reply_to?: MailAddress | null;
  /** Milliseconds since epoch. */
  date: number;
  subject: string;
  snippet: string;
  html?: string | null;
  text?: string | null;
  labels: string[];
  attachments: MailAttachment[];
}
export interface MailThreadData { thread_id: string; subject: string; messages: MailMessage[] }

export type SendMode = "new" | "reply" | "reply_all" | "forward";
export interface SendParams {
  account: string;
  mode: SendMode;
  thread_id?: string;
  message_id?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject?: string;
  body: string;
  is_html: false;
  attachments: string[];
  request_id: string;
}
export type DraftParams = Omit<SendParams, "mode"> & { mode: Exclude<SendMode, "forward"> };

/** Thrown host strings are surfaced verbatim; this normalises whatever was thrown into text. */
export function errorText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  try { return JSON.stringify(e); } catch { return String(e); }
}

export const newRequestId = () => `scout-mail-${crypto.randomUUID()}`;

export const loadMailThread = (account: string, threadId?: string, messageId?: string) =>
  invoke<MailThreadData>("scout_mail_thread", { params: { account, thread_id: threadId, message_id: messageId } });
export const downloadMailAttachment = (account: string, messageId: string, attachmentId: string, name: string) =>
  invoke<{ path: string; size?: number; mime?: string | null; dataBase64?: string }>("scout_mail_attachment", { params: { account, message_id: messageId, attachment_id: attachmentId, name } });
/** `warning` is set only when the provider reported one (Apple Mail: "Sent as plain text ..."); `queued` when the provider accepted the send but has no message id yet. */
export type SendResult = { message_id?: string | null; thread_id?: string | null; queued?: boolean; warning?: string };
export type DraftResult = { draft_id: string; warning?: string };
export const sendMail = (params: SendParams) => invoke<SendResult>("scout_mail_send", { params });
export const saveMailDraft = (params: DraftParams) => invoke<DraftResult>("scout_mail_draft", { params });
/** The provider's warning as a non-empty string, or "" when there is none. */
export const warningOf = (r: unknown): string => { const w = (r as { warning?: unknown } | null | undefined)?.warning; return typeof w === "string" ? w.trim() : ""; };

// ---- plain-text transcript cache (read by the chat) ----

const transcripts = new Map<string, string>();
export function cachedThreadText(itemId: string): string | undefined { return transcripts.get(itemId); }

export function htmlToText(html: string): string {
  return decodeHtmlEntities(html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, ""))
    .replace(/\n{3,}/g, "\n\n").trim();
}

export const messageText = (m: MailMessage) => (m.text?.trim() ? m.text.trim() : m.html ? htmlToText(m.html) : decodeHtmlEntities(m.snippet));
export const addressLabel = (a: MailAddress) => (a.name ? `${a.name} <${a.email}>` : a.email);

export function threadTranscript(t: MailThreadData): string {
  return t.messages.map(m => `From ${addressLabel(m.from)} · ${new Date(m.date).toISOString()}\n\n${messageText(m)}`).join("\n\n---\n\n");
}
export function setCachedThreadText(itemId: string, text: string) { transcripts.set(itemId, text); }
export function rememberThread(itemId: string, t: MailThreadData) { setCachedThreadText(itemId, threadTranscript(t)); }

/** Remove scripts, inline handlers and javascript: URLs. Defence in depth: the iframe sandbox has no allow-scripts. */
export function sanitizeEmailHtml(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<script\b[^>]*\/?>/gi, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|src|action)\s*=\s*(["']?)\s*javascript:[^"'>\s]*\2/gi, '$1="#"');
}
