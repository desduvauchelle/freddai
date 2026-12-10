import { openPath } from "@tauri-apps/plugin-opener";
import { ChevronDown, CornerUpLeft, CornerUpRight, Forward, Paperclip } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { MailComposer } from "./MailComposer";
import { addressLabel, downloadMailAttachment, errorText, loadMailThread, messageText, rememberThread, sanitizeEmailHtml, type MailAddress, type MailAttachment, type MailMessage, type MailThreadData, type SendMode, type SendResult, warningOf } from "./mail-api";
import "./mail.css";
import { decodeHtmlEntities } from "../html-entities";

const HIDDEN_LABELS = /^(UNREAD|IMPORTANT|SENT|DRAFT|CHAT|STARRED|CATEGORY_.*)$/;
const prettyLabel = (l: string) => (l === "INBOX" ? "Inbox" : /^[A-Z_]+$/.test(l) ? l.charAt(0) + l.slice(1).toLowerCase().replace(/_/g, " ") : l);
const shortDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const fullDate = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

export const senderName = (a: MailAddress) => a.name?.trim() || a.email;
const initial = (a: MailAddress) => (senderName(a).trim()[0] ?? "?").toUpperCase();
const hue = (a: MailAddress) => [...a.email].reduce((n, c) => n + c.charCodeAt(0), 0) % 360;
export function sizeText(n?: number) { if (n == null) return ""; if (n < 1024) return `${n} B`; if (n < 1048576) return `${Math.round(n / 1024)} KB`; return `${(n / 1048576).toFixed(1)} MB`; }

function MailAvatar({ a }: { a: MailAddress }) {
  return <span className="mail-avatar" aria-hidden="true" style={{ background: `hsl(${hue(a)} 55% 45%)` }}>{initial(a)}</span>;
}

function HtmlBody({ html }: { html: string }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(60);
  const srcDoc = useCallback(() => {
    const fg = getComputedStyle(document.documentElement).getPropertyValue("--foreground").trim() || "#222";
    return `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>html,body{margin:0;padding:0;background:transparent}body{color:${fg};font:14px/1.55 -apple-system,system-ui,sans-serif;word-break:break-word;overflow-wrap:anywhere}img{max-width:100%;height:auto}a{color:#6ea8fe}blockquote{margin:8px 0 8px 4px;padding-left:10px;border-left:2px solid #8884}</style></head><body>${sanitizeEmailHtml(html)}</body></html>`;
  }, [html]);
  const measure = () => {
    const doc = ref.current?.contentDocument;
    if (doc?.body) setHeight(Math.max(24, doc.body.scrollHeight + 4));
  };
  const onLoad = () => {
    measure();
    const doc = ref.current?.contentDocument;
    if (doc && typeof ResizeObserver !== "undefined") new ResizeObserver(measure).observe(doc.documentElement);
    doc?.querySelectorAll("img").forEach(i => i.addEventListener("load", measure));
  };
  return <iframe ref={ref} className="mail-html" title="Message content" sandbox="allow-same-origin allow-popups" srcDoc={srcDoc()} style={{ height }} onLoad={onLoad} />;
}

function AttachmentChip({ account, messageId, a }: { account: string; messageId: string; a: MailAttachment }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true); setError(null);
    try { const { path } = await downloadMailAttachment(account, messageId, a.id, a.name); await openPath(path); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <span className="mail-att-wrap">
      <button type="button" className="mail-att" onClick={run} disabled={busy} aria-label={`Attachment ${a.name}`}>
        <Paperclip size={12} aria-hidden="true" /><span className="mail-att-name">{a.name}</span><em>{busy ? "Downloading…" : sizeText(a.size)}</em>
      </button>
      {error && <span className="mail-error" role="alert">{error}</span>}
    </span>
  );
}

function recipientLine(m: MailMessage, me: string) {
  const name = (a: MailAddress) => (a.email.toLowerCase() === me.toLowerCase() ? "me" : senderName(a));
  const lead = `to ${m.to.map(name).join(", ") || "undisclosed recipients"}`;
  return m.cc.length ? `${lead}, cc ${m.cc.map(name).join(", ")}` : lead;
}

function ExpandedMessage({ m, account, onCollapse }: { m: MailMessage; account: string; onCollapse: () => void }) {
  const [details, setDetails] = useState(false);
  const list = (label: string, xs: MailAddress[]) => (xs.length ? <div><span>{label}:</span> {xs.map(addressLabel).join(", ")}</div> : null);
  return (
    <div className="mail-msg mail-msg-open">
      <div className="mail-msg-head">
        <MailAvatar a={m.from} />
        <div className="mail-msg-who">
          <div className="mail-msg-from" onClick={onCollapse}><b>{senderName(m.from)}</b> <span className="mail-muted">&lt;{m.from.email}&gt;</span></div>
          <div className="mail-muted mail-msg-to">
            {recipientLine(m, account)}
            <button type="button" className="mail-icon" aria-label="Show details" aria-expanded={details} onClick={() => setDetails(d => !d)}><ChevronDown size={13} aria-hidden="true" /></button>
          </div>
          {details && (
            <div className="mail-details" aria-label="Message details">
              <div><span>From:</span> {addressLabel(m.from)}</div>
              {list("To", m.to)}{list("Cc", m.cc)}{list("Bcc", m.bcc)}
              <div><span>Date:</span> {fullDate.format(m.date)}</div>
            </div>
          )}
        </div>
        <time className="mail-muted mail-msg-date">{fullDate.format(m.date)}</time>
      </div>
      <div className="mail-msg-body">
        {m.html ? <HtmlBody html={m.html} /> : <div className="mail-text">{messageText(m)}</div>}
      </div>
      {m.attachments.length > 0 && (
        <div className="mail-atts" aria-label="Attachments">{m.attachments.map(a => <AttachmentChip key={a.id} account={account} messageId={m.id} a={a} />)}</div>
      )}
    </div>
  );
}

export interface MailThreadProps {
  account: string;
  threadId?: string;
  messageId?: string;
  itemId: string;
  /** Bump to open the composer in reply mode (the item header's Reply button). */
  replyRequest?: number;
  /** The host already shows the subject (item panel header): skip the big subject heading and report the label chips through `onLabels` instead. */
  hideSubject?: boolean;
  onLabels?: (labels: string[]) => void;
}

/** "Sent", or "Handed to Mail to send" when the provider queued it without an id, plus any provider warning. */
const sentText = (r?: SendResult) => [r?.queued ? "Handed to Mail to send" : "Sent", warningOf(r)].filter(Boolean).join(". ");

export function MailThread({ account, threadId, messageId, itemId, replyRequest, hideSubject, onLabels }: MailThreadProps) {
  const [data, setData] = useState<MailThreadData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [composer, setComposer] = useState<SendMode | null>(null);
  const [sent, setSent] = useState(false);
  const [sentNote, setSentNote] = useState("Sent");

  useEffect(() => { setData(null); setComposer(null); setSent(false); }, [itemId]);
  useEffect(() => {
    let live = true;
    setError(null);
    loadMailThread(account, threadId, messageId).then(t => {
      if (!live) return;
      rememberThread(itemId, t);
      setData(t);
      setOpen(new Set(t.messages.length ? [t.messages[t.messages.length - 1]!.id] : []));
    }, e => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, [account, threadId, messageId, itemId, tick]);
  const labelKey = data ? [...new Set(data.messages.flatMap(x => x.labels))].filter(l => !HIDDEN_LABELS.test(l)).map(prettyLabel).join("\n") : "";
  useEffect(() => { if (hideSubject) onLabels?.(labelKey ? labelKey.split("\n") : []); }, [hideSubject, onLabels, labelKey]);
  useEffect(() => { if (replyRequest) { setComposer("reply"); setSent(false); } }, [replyRequest]);

  if (error) {
    return (
      <div className="mail-thread" aria-label="Email thread">
        <p className="mail-error" role="alert">{error}</p>
        <div><button type="button" className="mail-btn" onClick={() => setTick(t => t + 1)}>Retry</button></div>
      </div>
    );
  }
  if (!data) {
    return <div className="mail-thread mail-loading" aria-label="Email thread" aria-busy="true"><div className="mail-skel mail-skel-title" /><div className="mail-skel" /><div className="mail-skel" /><div className="mail-skel mail-skel-short" /></div>;
  }

  const msgs = data.messages;
  const last = msgs[msgs.length - 1];
  const labels = [...new Set(msgs.flatMap(m => m.labels))].filter(l => !HIDDEN_LABELS.test(l));
  const toggle = (id: string) => setOpen(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const start = (mode: SendMode) => { setComposer(mode); setSent(false); };

  return (
    <div className="mail-thread" aria-label="Email thread">
      {!hideSubject && <h3 className="mail-subject-h">{data.subject || msgs[0]?.subject || "(no subject)"}{labels.map(l => <span key={l} className="mail-label">{prettyLabel(l)}</span>)}</h3>}
      <div className="mail-list">
        {msgs.map(m => open.has(m.id)
          ? <ExpandedMessage key={m.id} m={m} account={account} onCollapse={() => toggle(m.id)} />
          : (
            <button key={m.id} type="button" className="mail-msg mail-msg-row" aria-expanded="false" onClick={() => toggle(m.id)}>
              <MailAvatar a={m.from} /><b className="mail-row-name">{senderName(m.from)}</b><span className="mail-row-snip">{decodeHtmlEntities(m.snippet)}</span>
              {m.attachments.length > 0 && <Paperclip size={12} aria-label="Has attachments" />}<time className="mail-muted">{shortDate.format(m.date)}</time>
            </button>
          ))}
      </div>
      {sent && <p className="mail-note" role="status">{sentNote}</p>}
      {composer
        ? <MailComposer key={composer} account={account} mode={composer} threadId={data.thread_id} message={last} onClose={() => setComposer(null)} onSent={r => { setComposer(null); setSent(true); setSentNote(sentText(r)); setTick(t => t + 1); }} />
        : (
          <div className="mail-actions">
            <button type="button" className="mail-btn mail-btn-pill" onClick={() => start("reply")}><CornerUpLeft size={14} aria-hidden="true" />Reply</button>
            <button type="button" className="mail-btn mail-btn-pill" onClick={() => start("reply_all")}><CornerUpRight size={14} aria-hidden="true" />Reply all</button>
            <button type="button" className="mail-btn mail-btn-pill" onClick={() => start("forward")}><Forward size={14} aria-hidden="true" />Forward</button>
          </div>
        )}
    </div>
  );
}
