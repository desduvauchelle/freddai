import type { Message } from '../desktop/types';
import type { ToolTextReader } from './ToolText';

/** Gmail MCP tools that get an email card in the transcript. Matched by suffix because provider prefixes vary. */
const READ = /(^|__)freddai_gmail_read$/;
/** New unified tool: serves Gmail (backend google|services) and Apple Mail; only Gmail results get the card. */
const MAIL_READ = /(^|__)freddai_mail_read$/;
const DRAFT = /(^|__)freddai_gmail_draft_(create|update)$/;
/** New family: one draft tool with an `action` input (create|update|delete|list, default create). */
const MAIL_DRAFT = /(^|__)freddai_mail_draft$/;
const SEND = /(^|__)freddai_(gmail|mail)_send$/;

/** True for a draft call that produces a draft card: old create/update tools, or freddai_mail_draft with action create/update (default create). */
function isDraftCard(name: string, input: unknown): boolean {
  if (DRAFT.test(name)) return true;
  if (!MAIL_DRAFT.test(name)) return false;
  const action = str(record(input)?.action) ?? 'create';
  return action === 'create' || action === 'update';
}

/** freddai_mail_read gets the Gmail card only for a message/thread read on a google or services backend (never Apple Mail, never a listing). */
function mailReadIsGmail(input: unknown, result: Entry | undefined): boolean {
  const i = record(input);
  if (!result || !(str(i?.message_id) || str(i?.thread_id))) return false;
  const payload = resultPayload(result.message.text);
  if (payload) return payload.backend === 'google' || payload.backend === 'services';
  // Truncated preview: the trailing `backend` field may be cut off, so only exclude what is positively Apple Mail.
  return result.message.toolTextBytes != null && !/backend\\*":\\*"apple_mail/.test(result.message.text);
}

export type GmailCardSpec = {
  key: string;
  kind: 'read' | 'draft';
  call: Message;
  /** The tool_result message; always present (cards wait for the result). */
  result: Message;
};

const record = (v: unknown): Record<string, unknown> | undefined => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
export const parseJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };
const str = (v: unknown) => typeof v === 'string' && v.trim() ? v : undefined;

/** The text a tool_result carries: MCP content blocks, a bare string, or nothing. */
function resultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = content.flatMap(block => { const t = record(block)?.text; return typeof t === 'string' ? [t] : []; });
    return parts.length ? parts.join('') : undefined;
  }
  return undefined;
}

/** The compact JSON payload a successful Gmail tool returned, or undefined when it is not parseable. */
export function resultPayload(resultMessageText: string): Record<string, unknown> | undefined {
  const obj = record(parseJson(resultMessageText));
  if (!obj) return undefined;
  const text = resultText(obj.content);
  return record(text !== undefined ? parseJson(text) : obj.content) ?? record(obj.structuredContent);
}

type Entry = { message: Message; obj: Record<string, unknown> };
function entries(messages: readonly Message[]): Entry[] {
  const out: Entry[] = [];
  for (const message of messages) {
    // Truncated previews still carry type/id/name, which is all pairing needs.
    const obj = record(parseJson(message.text));
    if (obj) out.push({ message, obj });
  }
  return out;
}

/** tool_result messages by the tool_use id they answer. Previews drop tool_use_id, so the `result-{id}` message id is the fallback. */
function resultsByCall(list: Entry[]) {
  const results = new Map<string, Entry>();
  for (const e of list) {
    if (e.obj.type !== 'tool_result') continue;
    const id = str(e.obj.tool_use_id) ?? (e.message.id.startsWith('result-') ? e.message.id.slice('result-'.length) : undefined);
    if (id) results.set(id, e);
  }
  return results;
}
const failed = (e: Entry) => e.obj.is_error === true || e.obj.status === 'failed';

/** Gmail read/draft calls with a successful result, in transcript order. Calls still running or failed produce nothing. */
export function parseGmailCards(messages: readonly Message[]): GmailCardSpec[] {
  const list = entries(messages);
  const results = resultsByCall(list);
  const specs: GmailCardSpec[] = [];
  for (const e of list) {
    if (e.obj.type !== 'tool_use') continue;
    const name = str(e.obj.name), id = str(e.obj.id);
    if (!name || !id) continue;
    const kind = READ.test(name) ? 'read' : MAIL_READ.test(name) ? (mailReadIsGmail(e.obj.input, results.get(id)) ? 'read' : undefined) : isDraftCard(name, e.obj.input) ? 'draft' : undefined;
    if (!kind) continue;
    const result = results.get(id);
    if (!result || failed(result)) continue;
    specs.push({ key: id, kind, call: e.message, result: result.message });
  }
  return specs;
}

/** Draft ids a successful `freddai_gmail_send` / `freddai_mail_send` call has sent anywhere in the transcript. */
export function parseSentDrafts(messages: readonly Message[]): Set<string> {
  const list = entries(messages);
  const results = resultsByCall(list);
  const sent = new Set<string>();
  for (const e of list) {
    if (e.obj.type !== 'tool_use' || !SEND.test(str(e.obj.name) ?? '')) continue;
    const draft = str(record(e.obj.input)?.draft_id);
    const result = str(e.obj.id) ? results.get(e.obj.id as string) : undefined;
    if (draft && result && !failed(result)) sent.add(draft);
  }
  return sent;
}

/** Full text of a possibly truncated tool message, stitched from the host's pages. Rejects loudly when it cannot be read. */
export async function readFullText(message: Message, reader: ToolTextReader | undefined): Promise<string> {
  if (message.toolTextBytes == null) return message.text;
  if (!reader) throw new Error('Tool details are unavailable in this window.');
  let text = '', offset = 0;
  for (let pages = 0; pages < 64; pages++) {
    const reply = await reader(message.id, offset, message.toolTextHash);
    if ('expired' in reply && reply.expired) throw new Error(`Full tool output is no longer stored (kept ${reply.retentionDays} days).`);
    const page = reply as { text: string; nextOffset: number | null };
    text += page.text;
    if (page.nextOffset == null) return text;
    offset = page.nextOffset;
  }
  throw new Error('Tool output is too large to read.');
}

export type CardIdentity = {
  account?: string; messageId?: string; threadId?: string; draftId?: string;
  /** Draft lives on the Connected services (Composio) backend: the Google host ops cannot see it. */
  services?: boolean;
  /** Attachment file names the draft tool reported (or was given), for read-only display. */
  attachmentNames?: string[];
};

/** File names from a tool `attachments` value: strings (names or absolute paths) or {filename|name} objects. */
function attachmentNamesOf(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap(x => {
    const s = typeof x === 'string' ? x : str(record(x)?.filename) ?? str(record(x)?.name);
    return s ? [s.split(/[\\/]/).pop() || s] : [];
  });
}

/** The small identifiers a card needs: from the call input (account, message/thread/draft id) and, for draft_create, the result's draft_id. */
export async function resolveIdentity(spec: GmailCardSpec, reader: ToolTextReader | undefined): Promise<CardIdentity> {
  const call = record(parseJson(await readFullText(spec.call, reader)));
  const input = record(call?.input) ?? {};
  const identity: CardIdentity = { account: str(input.account), messageId: str(input.message_id), threadId: str(input.thread_id), draftId: str(input.draft_id) };
  if (spec.kind === 'draft') {
    const payload = resultPayload(await readFullText(spec.result, reader));
    if (!identity.draftId) identity.draftId = str(payload?.draft_id);
    identity.account ??= str(payload?.account);
    identity.services = payload?.backend === 'services' || str(payload?.connected_account_id) !== undefined;
    const names = attachmentNamesOf(payload?.attachments);
    identity.attachmentNames = names.length ? names : attachmentNamesOf(input.attachments);
    if (!identity.draftId) throw new Error('The draft tool result has no draft_id.');
  }
  if (spec.kind === 'read' && !identity.messageId && !identity.threadId) throw new Error('The read call has no message_id or thread_id.');
  return identity;
}

// ---- Host reply shapes -------------------------------------------------------------------

export type CardAttachment = { attachment_id?: string; filename?: string; mime_type?: string; size?: number };
export type CardMessage = {
  id?: string; threadId?: string; from?: string; to?: string; cc?: string; bcc?: string; subject?: string; date?: string;
  body?: string; truncated?: boolean; attachments?: CardAttachment[]; warnings?: string[];
};
export type MessageReply = { account?: string; thread_id?: string; messages?: CardMessage[] } & CardMessage;
export type DraftView = {
  account?: string; draft_id: string; message_id?: string; thread_id?: string; from?: string;
  to?: string[]; cc?: string[]; bcc?: string[]; subject?: string; body?: string; has_html?: boolean;
  attachments?: CardAttachment[]; missing?: boolean;
};

export const formatBytes = (n: number | undefined) => n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`;
const list = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' && v.trim() ? v.split(',').map(s => s.trim()).filter(Boolean) : [];
export const splitAddresses = (value: string) => value.split(/[,;]/).map(s => s.trim()).filter(Boolean);
export const joinAddresses = (values: readonly string[] | undefined) => (values ?? []).join(', ');

/** Best-effort read-only draft from the draft tool call's own input, for when no host command is available. */
export function draftFromInput(callText: string, draftId: string): DraftView | undefined {
  const input = record(record(parseJson(callText))?.input);
  if (!input) return undefined;
  return { draft_id: draftId, account: str(input.account), to: list(input.to), cc: list(input.cc), bcc: list(input.bcc), subject: str(input.subject) ?? '', body: str(input.body) ?? '' };
}

/** Normalizes the MCP read result (a message or a thread) into a message list. */
export function messagesOf(reply: MessageReply): CardMessage[] {
  return Array.isArray(reply.messages) ? reply.messages : [reply];
}

/** Tauri commands take camelCase argument names; the paired phone sends the host's snake_case. Same operations, one adapter. */
export const camelKeys = (input: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(input).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()), v]));
