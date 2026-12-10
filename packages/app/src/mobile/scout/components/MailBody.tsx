import { useEffect, useRef, useState } from 'react';
import type { CompanionClient } from '../../companion';
import { addressLabel, messageText, sanitizeEmailHtml, type MailMessage, type MailThreadData } from '../../../desktop/scout/mail/mail-api';
import { mailThread } from '../scout-client';
import { errorMessage } from '../types';
import { dateTimeLabel } from './scout-format';

/**
 * An HTML mail body: sanitised with the desktop mail view's sanitiser, then shown in an iframe that has no scripts
 * (sandbox without allow-scripts) and a CSP that forbids them. Plain text mail never goes through this.
 */
export function HtmlBody({ html }: { html: string }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(80);
  const fg = typeof document === 'undefined' ? '#222' : getComputedStyle(document.documentElement).getPropertyValue('--foreground').trim() || '#222';
  const link = typeof document !== 'undefined' && document.documentElement.classList.contains('dark') ? '#6ea8fe' : '#1d4ed8';
  const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'"><base target="_blank"><style>html,body{margin:0;padding:0;background:transparent}body{color:${fg};font:15px/1.5 -apple-system,system-ui,sans-serif;word-break:break-word;overflow-wrap:anywhere}img{max-width:100%;height:auto}a{color:${link}}blockquote{margin:8px 0 8px 4px;padding-left:10px;border-left:2px solid #8884}</style></head><body>${sanitizeEmailHtml(html)}</body></html>`;
  const measure = () => { const doc = ref.current?.contentDocument; if (doc?.documentElement) setHeight(Math.max(40, Math.max(doc.documentElement.scrollHeight, doc.body?.scrollHeight ?? 0) + 8)); };
  // Fonts and images settle after load: measure again so the last line (e.g. a "Read online" link) is never clipped.
  useEffect(() => { const t = [100, 400, 1200].map(ms => window.setTimeout(measure, ms)); return () => t.forEach(window.clearTimeout); }, [html]);
  return <iframe ref={ref} className="scout-mail-html" title="Message content" sandbox="allow-same-origin allow-popups" srcDoc={srcDoc} style={{ height }} onLoad={measure} />;
}

function Message({ m, open }: { m: MailMessage; open: boolean }) {
  return <details className="scout-msg" open={open}>
    <summary><b className="scout-trunc">{m.from.name?.trim() || m.from.email}</b><span className="scout-muted">{dateTimeLabel(m.date)}</span></summary>
    <p className="scout-muted scout-msg-to">{addressLabel(m.from)}</p>
    {m.html ? <HtmlBody html={m.html} /> : <div className="scout-mail-text">{messageText(m)}</div>}
  </details>;
}

export type MailRef = { account: string; threadId?: string; messageId?: string };

/** Loads one mail thread from the Mac and shows it read-only: sender, date, body. Errors show the Mac's text with a Retry. */
export function MailBody({ client, mail }: { client: CompanionClient; mail: MailRef }) {
  const [state, setState] = useState<{ status: 'loading' } | { status: 'error'; error: string } | { status: 'ready'; data: MailThreadData }>({ status: 'loading' });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ status: 'loading' });
    mailThread(client, { account: mail.account, ...(mail.threadId ? { thread_id: mail.threadId } : {}), ...(mail.messageId ? { message_id: mail.messageId } : {}) })
      .then(data => { if (live) setState({ status: 'ready', data }); }, e => { if (live) setState({ status: 'error', error: errorMessage(e) }); });
    return () => { live = false; };
  }, [client, mail.account, mail.threadId, mail.messageId, tick]);
  if (state.status === 'loading') return <p role="status" className="scout-muted">Loading the email…</p>;
  if (state.status === 'error') return <div><p role="alert" className="scout-error">{state.error}</p><button type="button" className="scout-link" onClick={() => setTick(t => t + 1)}>Retry</button></div>;
  const msgs = state.data.messages;
  if (!msgs.length) return <p className="scout-muted">This thread has no messages.</p>;
  return <div className="scout-mail" aria-label="Email thread">{msgs.map((m, i) => <Message key={m.id} m={m} open={i === msgs.length - 1} />)}</div>;
}
