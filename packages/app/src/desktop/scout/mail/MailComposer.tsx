import { open } from "@tauri-apps/plugin-dialog";
import { Paperclip, X } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { saveMailDraft, sendMail, errorText, newRequestId, warningOf, type SendResult, type MailAddress, type MailMessage, type SendMode } from "./mail-api";

export const VALID_EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

/** Accepts "Name <a@b.co>" too. */
const addressOf = (s: string) => (s.match(/<([^>]+)>\s*$/)?.[1] ?? s).trim();

export function RecipientInput({ label, value, onChange, autoFocus }: { label: string; value: string[]; onChange: (v: string[]) => void; autoFocus?: boolean }) {
  const [text, setText] = useState("");
  const commit = (raw = text) => {
    const parts = raw.split(/[,;\n]/).map(addressOf).filter(Boolean).filter(p => !value.some(v => v.toLowerCase() === p.toLowerCase()));
    if (parts.length) onChange([...value, ...parts]);
    setText("");
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { commit(); return; }
    if (e.key === "Enter" || e.key === ",") { e.preventDefault(); commit(); }
    else if (e.key === "Backspace" && !text && value.length) onChange(value.slice(0, -1));
  };
  return (
    <div className="mail-field">
      <span className="mail-field-label">{label}</span>
      <div className="mail-chips">
        {value.map(v => (
          <span key={v} className={`mail-chip${VALID_EMAIL.test(v) ? "" : " mail-chip-bad"}`} title={VALID_EMAIL.test(v) ? v : `${v} is not a valid address`}>
            {v}<button type="button" aria-label={`Remove ${v}`} onClick={() => onChange(value.filter(x => x !== v))}><X size={11} aria-hidden="true" /></button>
          </span>
        ))}
        <input aria-label={label} autoFocus={autoFocus} value={text} onChange={e => setText(e.target.value)} onKeyDown={onKey} onBlur={() => commit()} />
      </div>
    </div>
  );
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const uniq = (xs: string[]) => xs.filter((x, i) => xs.findIndex(y => same(x, y)) === i);

export function prefill(mode: SendMode, m: MailMessage | undefined, me: string): { to: string[]; cc: string[]; subject: string } {
  const base = m?.subject ?? "";
  const re = /^re:/i.test(base) ? base : `Re: ${base}`;
  if (!m) return { to: [], cc: [], subject: "" };
  const sender = (m.reply_to?.email || m.from.email);
  if (mode === "forward") return { to: [], cc: [], subject: /^fwd?:/i.test(base) ? base : `Fwd: ${base}` };
  if (mode === "reply") return { to: [sender], cc: [], subject: re };
  const others = (xs: MailAddress[]) => xs.map(a => a.email).filter(e => !same(e, me));
  return { to: uniq([sender, ...others(m.to)]).filter(e => !same(e, me)), cc: uniq(others(m.cc)), subject: re };
}

const TITLE: Record<SendMode, string> = { new: "New message", reply: "Reply", reply_all: "Reply all", forward: "Forward" };
const baseName = (p: string) => p.split(/[\\/]/).pop() || p;

export interface MailComposerProps {
  account: string;
  mode: SendMode;
  threadId?: string;
  /** The message being replied to or forwarded (last message of the thread). */
  message?: MailMessage;
  onClose: () => void;
  onSent: (result?: SendResult) => void;
}

export function MailComposer({ account, mode, threadId, message, onClose, onSent }: MailComposerProps) {
  const init = prefill(mode, message, account);
  const [to, setTo] = useState(init.to);
  const [cc, setCc] = useState(init.cc);
  const [bcc, setBcc] = useState<string[]>([]);
  const [showCc, setShowCc] = useState(init.cc.length > 0);
  const [showBcc, setShowBcc] = useState(false);
  const [subject, setSubject] = useState(init.subject);
  const [editSubject, setEditSubject] = useState(mode === "forward" || mode === "new");
  const [body, setBody] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [busy, setBusy] = useState<"send" | "draft" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const requestId = useRef<string | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  // Reset the idempotency key whenever the content changes: a retry of the same click reuses it, an edited message does not.
  useEffect(() => { requestId.current = null; }, [to, cc, bcc, subject, body, files]);
  useEffect(() => { const el = bodyRef.current; if (el) { el.style.height = "auto"; el.style.height = `${Math.max(120, el.scrollHeight)}px`; } }, [body]);

  const all = [...to, ...cc, ...bcc];
  const canSend = !busy && all.length > 0 && all.every(a => VALID_EMAIL.test(a)) && to.length + cc.length + bcc.length > 0;
  const params = () => ({
    account, mode, thread_id: threadId, message_id: message?.id, to, cc, bcc, subject: subject || undefined, body, is_html: false as const, attachments: files,
    request_id: (requestId.current ??= newRequestId()),
  });

  const send = async () => {
    if (!canSend) return;
    setBusy("send"); setError(null); setNote(null);
    try {
      const p = params();
      const sent = await sendMail(p);
      requestId.current = null;
      onSent(sent);
    } catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };
  const draft = async () => {
    if (busy || mode === "forward") return;
    setBusy("draft"); setError(null); setNote(null);
    try {
      const { mode: m, ...rest } = params();
      const saved = await saveMailDraft({ ...rest, mode: m as Exclude<SendMode, "forward"> });
      const warning = warningOf(saved);
      setNote(warning ? `Draft saved. ${warning}` : "Draft saved");
    } catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };
  const attach = async () => {
    try {
      const picked = await open({ multiple: true });
      const list = picked == null ? [] : Array.isArray(picked) ? picked : [picked];
      const paths = list.map(p => (typeof p === "string" ? p : (p as { path: string }).path));
      if (paths.length) setFiles(f => uniq([...f, ...paths]));
    } catch (e) { setError(errorText(e)); }
  };

  return (
    <form className="mail-composer" aria-label={TITLE[mode]} onSubmit={e => { e.preventDefault(); void send(); }}
      onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); void send(); } }}>
      <header><b>{TITLE[mode]}</b><button type="button" className="mail-icon" aria-label="Close composer" onClick={onClose}><X size={14} aria-hidden="true" /></button></header>
      <div className="mail-cc-toggles">
        {!showCc && <button type="button" onClick={() => setShowCc(true)}>Cc</button>}
        {!showBcc && <button type="button" onClick={() => setShowBcc(true)}>Bcc</button>}
      </div>
      <RecipientInput label="To" value={to} onChange={setTo} autoFocus={mode === "forward"} />
      {showCc && <RecipientInput label="Cc" value={cc} onChange={setCc} />}
      {showBcc && <RecipientInput label="Bcc" value={bcc} onChange={setBcc} />}
      <div className="mail-field">
        <span className="mail-field-label">Subject</span>
        {editSubject
          ? <input className="mail-subject" aria-label="Subject" value={subject} onChange={e => setSubject(e.target.value)} />
          : <button type="button" className="mail-subject-ro" aria-label="Subject" title="Click to edit the subject" onClick={() => setEditSubject(true)}>{subject}</button>}
      </div>
      <textarea ref={bodyRef} className="mail-body-input" aria-label="Message body" autoFocus={mode !== "forward"} value={body} onChange={e => setBody(e.target.value)} />
      {files.length > 0 && (
        <div className="mail-files" aria-label="Attachments">
          {files.map(f => <span key={f} className="mail-chip" title={f}><Paperclip size={11} aria-hidden="true" />{baseName(f)}<button type="button" aria-label={`Remove ${baseName(f)}`} onClick={() => setFiles(xs => xs.filter(x => x !== f))}><X size={11} aria-hidden="true" /></button></span>)}
        </div>
      )}
      {error && <p className="mail-error" role="alert">{error}</p>}
      {note && <p className="mail-note" role="status">{note}</p>}
      <footer>
        <button type="submit" className="mail-btn mail-btn-primary" disabled={!canSend}>{busy === "send" ? "Sending…" : "Send"}</button>
        {mode !== "forward" && <button type="button" className="mail-btn" onClick={attach}><Paperclip size={13} aria-hidden="true" />Attach files</button>}
        {mode !== "forward" && <button type="button" className="mail-btn" disabled={!!busy} onClick={draft}>{busy === "draft" ? "Saving…" : "Save draft"}</button>}
        <button type="button" className="mail-btn mail-btn-ghost" onClick={onClose}>Discard</button>
        {mode === "forward" && <span className="mail-hint">Forwarding keeps the original attachments.</span>}
      </footer>
    </form>
  );
}
