import { ExternalLink } from 'lucide-react';
import { createContext, useContext, useEffect, useRef, useState } from 'react';

/** Host hook: opens a Mac localhost URL as a preview (phone: native preview; desktop: side panel). Absent on standalone transcripts, so no chip renders. Rejects with `"<code>: <detail>"`. */
export type PreviewOpen = (url: string, opts?: { start?: boolean }) => Promise<void>;
export const PreviewContext = createContext<PreviewOpen | null>(null);

/** Host hook: opens a URL in the OS default browser (so the user's own cookies apply). `where` says which device opened it: the phone cannot reach a Mac localhost, so it asks the Mac. Rejects with a code string such as `external_open_failed`. Absent => no external button. */
export type PreviewExternalOpen = (url: string) => Promise<{ where: 'device' | 'mac' }>;
export const PreviewExternalContext = createContext<PreviewExternalOpen | null>(null);

/** The URL exactly as written (host, path, query, fragment kept: cookies are host-scoped), or undefined unless it is plain http(s) without credentials. */
export function safeExternalUrl(raw: string): string | undefined {
  let u: URL;
  try { u = new URL(raw.trim().replace(/[.,;:!?]+$/, '')); } catch { return undefined; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  if (u.username || u.password) return undefined;
  return u.href;
}

const LOCAL_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+[^\s<>"'`)\]]*/gi;

/** Normalizes a localhost-style URL to `http(s)://localhost:<port>/path`, or undefined when it is not one or the port is invalid. */
export function normalizeLocalhostUrl(raw: string): { url: string; port: number; key: string } | undefined {
  let u: URL;
  try { u = new URL(raw.replace(/[.,;:!?]+$/, '')); } catch { return undefined; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  if (!['localhost', '127.0.0.1', '0.0.0.0', '[::1]'].includes(u.hostname)) return undefined;
  const port = Number(u.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return undefined;
  return { url: `${u.protocol}//localhost:${port}${u.pathname}${u.search}${u.hash}`, port, key: `${port}${u.pathname}${u.search}` };
}

/** Distinct localhost previews in a message (one per port+path+query): the normalized URL for the internal preview and the URL as written for the external open. */
export function localhostPreviewLinks(text: string): { url: string; raw: string }[] {
  const seen = new Map<string, { url: string; raw: string }>();
  for (const m of text.match(LOCAL_URL) ?? []) {
    const n = normalizeLocalhostUrl(m);
    if (n && !seen.has(n.key)) seen.set(n.key, { url: n.url, raw: m.replace(/[.,;:!?]+$/, '') });
  }
  return [...seen.values()];
}

/** Distinct localhost previews in a message: one per port+path(+query). */
export function localhostPreviewUrls(text: string): string[] {
  return localhostPreviewLinks(text).map(l => l.url);
}

/** Splits a host rejection `"<code>: <detail>"` or bare `"<code>"`. Non-string errors become `preview_failed`. */
export function parsePreviewError(e: unknown): { code: string; detail: string } {
  if (e instanceof Error && /^preview_\w+(: |$)/.test(e.message)) e = e.message; // desktop provider throws Errors carrying a code
  if (typeof e !== 'string') return { code: 'preview_failed', detail: e instanceof Error ? e.message : String(e) };
  const i = e.indexOf(': ');
  return i < 0 ? { code: e, detail: '' } : { code: e.slice(0, i), detail: e.slice(i + 2) };
}

export function describePreviewError(code: string, detail: string, label: string): string {
  switch (code) {
    case 'preview_server_starting': return `Starting the server on ${label}…`;
    case 'preview_server_confirm': return `Nothing is listening on ${label}. Start it?`;
    case 'preview_start_timeout': return `The server for ${label} did not start within ${detail} s.`;
    case 'preview_server_failed': return `The server for ${label} exited. ${detail}`;
    case 'preview_port_unreachable': return `Nothing is listening on ${label}. Ask the agent to start the server, or to share it with a start command.`;
    case 'preview_not_granted': return `${label} was not shared in this thread.`;
    case 'preview_tunnel_unavailable': return `Could not reach the Freddai relay. ${detail}`;
    default: return `Preview failed: ${code}${detail ? ` (${detail})` : ''}`;
  }
}

/** Inline failure text plus the raw code, always visible for diagnosis. */
export function PreviewErrorText({ code, detail, label }: { code: string; detail: string; label: string }) {
  return <span className="preview-chip-error" role="alert">{describePreviewError(code, detail, label)} <code className="preview-chip-code">{code}</code></span>;
}

const DEFAULT_RETRY = { intervalMs: 2000, totalMs: 90000 };
export type PreviewRetry = { intervalMs: number; totalMs: number };

/** `preview_server_confirm` detail is `<command> @ <cwd>`; split on the last ` @ `. */
export function parseConfirmDetail(detail: string): { command: string; cwd: string } {
  const i = detail.lastIndexOf(' @ ');
  return i < 0 ? { command: detail, cwd: '' } : { command: detail.slice(0, i), cwd: detail.slice(i + 3) };
}

/** Replaces a leading home directory (/Users/x, /home/x) with `~`. */
export function shortenHome(path: string): string {
  return path.replace(/^(?:\/Users|\/home)\/[^/]+(?=\/|$)/, '~');
}

export type LocalhostPreview = {
  state: 'idle' | 'busy' | 'starting';
  error: { code: string; detail: string } | null;
  confirm: { command: string; cwd: string } | null;
  /** Opens, asking the Mac to start the server after the user confirmed. */
  start: () => void;
  /** Opens without starting anything; a stopped server yields `confirm`. */
  click: () => void;
};

/** Open + retry-while-starting + confirm state, shared by the Preview chip and localhost links. */
export function useLocalhostPreview(url: string, open: PreviewOpen, retry: PreviewRetry = DEFAULT_RETRY): LocalhostPreview {
  const [error, setError] = useState<{ code: string; detail: string } | null>(null);
  const [confirm, setConfirm] = useState<{ command: string; cwd: string } | null>(null);
  const [state, setState] = useState<'idle' | 'busy' | 'starting'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; clearTimeout(timer.current); }; }, []);
  const attempt = (startedAt: number, start: boolean) => {
    (start ? open(url, { start: true }) : open(url)).then(() => { if (alive.current) setState('idle'); }, e => {
      if (!alive.current) return;
      const parsed = parsePreviewError(e);
      if (parsed.code === 'preview_server_confirm') { setState('idle'); setConfirm(parseConfirmDetail(parsed.detail)); return; }
      if (parsed.code === 'preview_server_starting') {
        if (Date.now() - startedAt + retry.intervalMs < retry.totalMs) {
          setState('starting');
          timer.current = setTimeout(() => attempt(startedAt, start), retry.intervalMs);
          return;
        }
        console.error('preview_open_failed', { url, error: e });
        setState('idle'); setError({ code: 'preview_start_timeout', detail: String(Math.round(retry.totalMs / 1000)) });
        return;
      }
      console.error('preview_open_failed', { url, error: e });
      setState('idle'); setError(parsed);
    });
  };
  const run = (start: boolean) => { clearTimeout(timer.current); setError(null); setConfirm(null); setState('busy'); attempt(Date.now(), start); };
  return { state, error, confirm, start: () => run(true), click: () => run(false) };
}

/** Confirmation line: asks before Freddai runs the share's start command on the Mac. */
export function PreviewConfirm({ label, confirm, onStart }: { label: string; confirm: { command: string; cwd: string }; onStart: () => void }) {
  return <span className="preview-chip-confirm" role="alert">
    {describePreviewError('preview_server_confirm', '', label)} <code className="preview-chip-command">{confirm.command}</code>
    {confirm.cwd && <span className="preview-chip-cwd"> in {shortenHome(confirm.cwd)}</span>}
    {' '}<button type="button" className="preview-chip-start" aria-label={`Start server for ${label}`} onClick={onStart}>Start server</button>
    {' '}<code className="preview-chip-code">preview_server_confirm</code>
  </span>;
}

/** Opens a URL in the default browser and reports loudly: error line + console event on failure, a note when the Mac opened it. */
function useExternalOpen(raw: string, openExternal: PreviewExternalOpen) {
  const [error, setError] = useState<{ code: string; detail: string } | null>(null);
  const [where, setWhere] = useState<'device' | 'mac' | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const click = () => {
    setError(null); setWhere(null);
    const safe = safeExternalUrl(raw);
    (safe ? openExternal(safe) : Promise.reject('external_open_invalid_url')).then(r => { if (alive.current) setWhere(r.where); }, e => {
      console.error('preview_external_open_failed', { url: raw, error: e });
      if (!alive.current) return;
      const text = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
      const m = /^(external_\w+)(?:: (.*))?$/.exec(text);
      setError(m ? { code: m[1], detail: m[2] ?? '' } : { code: 'external_open_failed', detail: text || String(e) });
    });
  };
  return { error, where, click };
}

function PreviewChip({ url, raw, open, openExternal, retry }: { url: string; raw: string; open: PreviewOpen; openExternal: PreviewExternalOpen | null; retry: PreviewRetry }) {
  const p = useLocalhostPreview(url, open, retry);
  const ext = useExternalOpen(raw, openExternal ?? (() => Promise.reject('external_open_failed')));
  const label = url.replace(/^https?:\/\//, '');
  const starting = p.state === 'starting';
  const preview = <button type="button" className="preview-chip" disabled={p.state !== 'idle'} title={`Preview ${url}`} aria-label={`Preview ${label}`} onClick={p.click}>{starting ? 'Starting ' : 'Preview '}<span>{label}</span>{starting && '…'}</button>;
  return <span className="preview-chip-wrap">
    {openExternal
      ? <span className="preview-chip-split">{preview}<button type="button" className="preview-chip-external" title={`Open ${label} in default browser`} aria-label={`Open ${label} in default browser`} onClick={ext.click}><ExternalLink size={14} aria-hidden="true" /></button></span>
      : preview}
    {starting && <span className="preview-chip-status" role="status">{describePreviewError('preview_server_starting', '', label)}</span>}
    {p.confirm && <PreviewConfirm label={label} confirm={p.confirm} onStart={p.start} />}
    {p.error && <PreviewErrorText code={p.error.code} detail={p.error.detail} label={label} />}
    {ext.where === 'mac' && <span className="preview-chip-status" role="status">Opened on your Mac's default browser. localhost runs on your Mac, so this phone can't open it directly.</span>}
    {ext.error && <span className="preview-chip-error" role="alert">Could not open {label} in the default browser. {ext.error.detail} <code className="preview-chip-code">{ext.error.code}</code></span>}
  </span>;
}

/** Chips for localhost links in one message. Renders nothing without a companion preview host. */
export function LocalhostPreviewChips({ text, retry = DEFAULT_RETRY }: { text: string; retry?: PreviewRetry }) {
  const open = useContext(PreviewContext);
  const openExternal = useContext(PreviewExternalContext);
  if (!open) return null;
  const links = localhostPreviewLinks(text);
  if (!links.length) return null;
  return <div className="preview-chips">{links.map(l => <PreviewChip key={l.url} url={l.url} raw={l.raw} open={open} openExternal={openExternal} retry={retry} />)}</div>;
}
