import { createContext, useContext, useCallback, useMemo, useEffect, useRef, useState, type ReactNode } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { BrowserContext } from '../conversation/browser-context';
import { MarkdownPanelContext } from '../conversation/markdown-panel-context';
import { MarkdownPanel } from './MarkdownPanel';
import { ExternalLink, Globe } from 'lucide-react';
import { safeExternalUrl } from '../conversation/localhostPreview';
import { DropdownMenuItem } from '@freddai/ui/components/dropdown-menu';
import './browser.css';
import { ThreadSheetLayout } from './ThreadSheet';
import type { ProjectServerStatus } from './useProjectServers';

type Profile = { id: string; name: string };
/** Built-in session shared by every thread of a project. Never a stored id (those are 'default' or UUIDs). */
export const PROJECT_PROFILE = '@project';
/** The native session string: hashed into the webview's WKWebsiteDataStore, so equal strings share logins. */
export function nativeSession(threadId: string, projectId: string, id: string) {
  if (id === PROJECT_PROFILE && projectId) return `project:${projectId}:default`;
  return threadId ? `thread:${threadId}:${id}` : id;
}
/** Port of a loopback http(s) URL (localhost, 127.0.0.1, [::1]); null for anything else. */
export function loopbackPort(value: string): number | null {
  try {
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return null;
    return Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  } catch { return null; }
}
function serverPort(s: ProjectServerStatus | null) {
  if (!s?.configured) return null;
  if (typeof s.port === 'number') return s.port;
  return s.url ? loopbackPort(s.url) : null;
}
export const SERVER_PROBE_MS = 2000;
export const SERVER_START_TIMEOUT_MS = 90_000;
type Down = { port: number };
const widthKey = 'freddai.browser.width.v1';
const clampWidth = (width: number) => Math.max(25, Math.min(75, width));
const storageKey = 'freddai.browser.sessions.v1';
const ToggleContext = createContext({ visible: false, toggle: () => {} });
export function BrowserToggle() {
  const { visible, toggle } = useContext(ToggleContext);
  return <DropdownMenuItem onSelect={toggle}><Globe size={14} />{visible ? 'Hide browser' : 'Show browser'}</DropdownMenuItem>;
}
const threadPages = new Map<string, { profile: string; url: string; address: string; visible: boolean; markdown?: string }>();
let nativeQueue: Promise<unknown> = Promise.resolve();
export function readBrowserProfiles(threadId = ''): Profile[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(threadId ? `${storageKey}.${threadId}` : storageKey) || 'null');
    if (Array.isArray(value) && value.length && value.every(p => p && typeof p.id === 'string' && p.id.length > 0 && p.id.length <= 128 && typeof p.name === 'string')) return value;
  } catch { /* Use the stable default store when preferences are unavailable. */ }
  return [{ id: 'default', name: 'Personal' }];
}
export function BrowserWorkspace({ children, threadId = '', projectId = '' }: { children: ReactNode; threadId?: string; projectId?: string }) {
  const sheet = useContext(ThreadSheetLayout);
  const setSheetPreview = sheet?.setPreview;
  const sheetResizing = sheet?.resizing ?? false;
  const [stored, setProfiles] = useState(() => readBrowserProfiles(threadId));
  const profiles = projectId ? [{ id: PROJECT_PROFILE, name: 'Project' }, ...stored] : stored;
  const [profile, setProfile] = useState(() => {
    const kept = threadPages.get(threadId)?.profile;
    if (kept && (kept !== PROJECT_PROFILE || projectId)) return kept;
    return projectId ? PROJECT_PROFILE : readBrowserProfiles(threadId)[0].id;
  });
  const [url, setUrl] = useState(() => threadPages.get(threadId)?.url ?? '');
  const [address, setAddress] = useState(() => threadPages.get(threadId)?.address ?? '');
  const [visible, setVisible] = useState(() => threadPages.get(threadId)?.visible ?? false);
  const [markdown, setMarkdown] = useState<string | undefined>(() => threadPages.get(threadId)?.markdown);
  useEffect(() => { setSheetPreview?.(visible); return () => setSheetPreview?.(false); }, [visible, setSheetPreview]);
  useEffect(() => { threadPages.set(threadId, { profile, url, address, visible, markdown }); }, [threadId, profile, url, address, visible, markdown]);
  const [navigation, setNavigation] = useState(0);
  const handledNavigation = useRef(0);
  const [error, setError] = useState('');
  const [newName, setNewName] = useState('');
  const [adding, setAdding] = useState(false);
  const [resizing, setResizing] = useState(false);
  const workspace = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const [browserWidth, setBrowserWidth] = useState(() => {
    try { const saved = Number(localStorage.getItem(widthKey)); return Number.isFinite(saved) && saved >= 25 && saved <= 75 ? saved : 46; }
    catch { return 46; }
  });
  const changeWidth = (value: number) => {
    const next = clampWidth(value);
    setBrowserWidth(next);
    try { localStorage.setItem(widthKey, String(next)); } catch { /* Resizing still works without storage. */ }
  };
  const area = useRef<HTMLDivElement>(null);
  const native = isTauri();
  const command = useCallback((action: string, id: string, target?: string, bounds?: number[]) => {
    const next = nativeQueue.catch(() => {}).then(() => invoke<string | null>('browser_view', { action, profile: nativeSession(threadId, projectId, id), url: target ?? null, bounds: bounds ?? null }));
    nativeQueue = next;
    return next;
  }, [threadId, projectId]);
  // The page the native view shows (opened URL, then followed by the status poll while the page is up).
  const current = useRef(url);
  const openMarkdown = useCallback((href: string) => { setMarkdown(href); setError(''); setVisible(true); }, []);
  const markdownPanel = useMemo(() => native ? { open: openMarkdown } : null, [native, openMarkdown]);
  const open = useCallback((value: string) => {
    current.current = value;
    setMarkdown(undefined);
    setAddress(value); setUrl(value); setError(''); setVisible(true); setNavigation(n => n + 1);
  }, []);
  // Loopback load failure: nothing listens on the page's port. The native view is hidden while this shows.
  const [down, setDown] = useState<Down | null>(null);
  const [server, setServer] = useState<ProjectServerStatus | null>(null);
  const [serverError, setServerError] = useState('');
  const [probeError, setProbeError] = useState('');
  const [starting, setStarting] = useState(false);
  const downRef = useRef(down); downRef.current = down;
  const startingRef = useRef(false);
  const probing = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const listening = useCallback(async (port: number) => {
    const r = await invoke<{ listening?: unknown } | null>('preview_port_listening', { port });
    if (typeof r?.listening !== 'boolean') throw new Error(`preview_port_listening returned an invalid response: ${JSON.stringify(r)}`);
    return r.listening;
  }, []);
  const loadServer = useCallback(async () => {
    if (!projectId) return null;
    try {
      const s = await invoke<ProjectServerStatus>('project_server_status', { project: projectId });
      if (alive.current) setServer(s);
      return s;
    } catch (e) {
      if (alive.current) setServerError(String(e));
      return null;
    }
  }, [projectId]);
  /** Probe the current loopback page; show the failure state when nothing listens, reload once it does. */
  const probe = useCallback(async () => {
    const port = downRef.current?.port ?? loopbackPort(current.current);
    if (port === null || probing.current) return;
    probing.current = true;
    try {
      const up = await listening(port);
      if (!alive.current) return;
      setProbeError('');
      if (up && downRef.current) { setDown(null); setServerError(''); open(current.current); }
      else if (!up && !downRef.current) { setDown({ port }); setServerError(''); void loadServer(); }
    } catch (e) {
      if (alive.current) setProbeError(String(e));
    } finally { probing.current = false; }
  }, [listening, loadServer, open]);
  const probeRef = useRef(probe); probeRef.current = probe;
  useEffect(() => {
    if (native && visible && url && !startingRef.current) void probeRef.current();
  }, [native, visible, url, navigation]);
  const startServer = async () => {
    if (!projectId || !down) return;
    const port = down.port;
    setServerError(''); setStarting(true); startingRef.current = true;
    const stop = (detail: string) => {
      startingRef.current = false;
      if (!alive.current) return;
      setStarting(false);
      if (detail) setServerError(detail);
    };
    try {
      const started = await invoke<ProjectServerStatus>('project_server_start', { project: projectId });
      if (!alive.current) return stop('');
      setServer(started);
      if (started?.state === 'failed') return stop(started.detail || 'The server failed to start.');
      const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
      for (;;) {
        if (await listening(port)) {
          stop('');
          if (alive.current) { setDown(null); open(current.current); }
          return;
        }
        if (!alive.current) return stop('');
        const status = await loadServer();
        if (status?.state === 'failed') return stop(status.detail || 'The server failed to start.');
        if (Date.now() >= deadline) return stop(`The server did not start listening on port ${port} within ${SERVER_START_TIMEOUT_MS / 1000} seconds.${status?.detail ? ` ${status.detail}` : ''}`);
        await new Promise(resolve => setTimeout(resolve, SERVER_PROBE_MS));
        if (!alive.current) return stop('');
      }
    } catch (e) {
      console.error(JSON.stringify({ event: 'browser.project_server_start_failed', project: projectId, port, error: String(e) }));
      stop(String(e));
    }
  };
  useEffect(() => {
    if (!native || !visible || !url || markdown !== undefined || !area.current) return;
    let disposed = false;
    const id = profile;
    let lastLayout = "";
    const update = (navigate: boolean) => {
      const rect = area.current?.getBoundingClientRect();
      if (!rect || rect.width < 1 || rect.height < 1) {
        if (lastLayout !== 'hidden') {
          lastLayout = 'hidden';
          void command('hide', id).catch(e => { if (!disposed) setError(String(e)); });
        }
        return;
      }
      // Native child views sit above HTML: hide while an application dialog is open.
      // Also hidden while the load-failure state shows: React content under the native view is invisible.
      const modal = !!down || resizing || sheetResizing || [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].some(dialog => !dialog.contains(area.current));
      // innerWidth changes with every app-wide interface zoom step, so the native view is re-placed (Rust scales CSS px to window points).
      const layout = JSON.stringify([modal, rect.x, rect.y, rect.width, rect.height, window.innerWidth]);
      if (!navigate && layout === lastLayout) return;
      lastLayout = layout;
      void (modal ? command('hide', id) : command(navigate ? 'navigate' : 'show', id, url, [rect.x, rect.y, rect.width, rect.height])).catch(e => { if (!disposed) setError(String(e)); });
    };
    update(navigation !== handledNavigation.current);
    handledNavigation.current = navigation;
    const resize = new ResizeObserver(() => update(false)); resize.observe(area.current);
    const mutations = new MutationObserver(() => update(false)); mutations.observe(document.body, { childList: true, subtree: true });
    const timer = setInterval(() => {
      update(false); // Also follow the sheet's opening transform after its animation settles.
      void command('status', id).then(live => {
        // While the failure state shows, keep probing the failed page, not whatever URL WebKit fell back to.
        if (!disposed && live && !downRef.current) current.current = live;
        if (!disposed && live) setAddress(previous => document.activeElement?.id === 'browser-address' ? previous : live);
      }).catch(() => {});
      // Cheap: a loopback TCP probe, only for loopback pages or while the failure state shows.
      if (!startingRef.current && (downRef.current || loopbackPort(current.current) !== null)) void probeRef.current();
    }, 1500);
    return () => { disposed = true; resize.disconnect(); mutations.disconnect(); clearInterval(timer); void command('hide', id).catch(() => {}); };
  }, [native, visible, markdown, profile, url, navigation, command, resizing, sheetResizing, down]);
  const act = (action: string) => {
    setError('');
    if (action === 'reload' && downRef.current) { void probe(); return; }
    void command(action, profile).then(() => { if (action === 'reload') void probe(); }).catch(e => setError(String(e)));
  };
  /** Opens the page the panel actually shows (live URL, full query + fragment) in the OS default browser, where the user's own cookies apply. */
  const openCurrentExternally = () => {
    const safe = safeExternalUrl(current.current || url);
    if (!safe) { console.error('browser_external_open_failed', { url: current.current || url, error: 'external_open_invalid_url' }); setError('Cannot open this page in the default browser: external_open_invalid_url'); return; }
    setError('');
    void openUrl(safe).catch(e => { console.error('browser_external_open_failed', { url: safe, error: e }); setError(`Could not open the page in the default browser: external_open_failed (${String(e)})`); });
  };
  const add = () => {
    if (!newName.trim()) return;
    const p = { id: crypto.randomUUID(), name: newName.trim().slice(0, 60) };
    const next = [...stored, p];
    try { localStorage.setItem(threadId ? `${storageKey}.${threadId}` : storageKey, JSON.stringify(next)); }
    catch { setError('Could not save the session. Check available storage.'); return; }
    setProfiles(next); setProfile(p.id); setNewName(''); setAdding(false);
  };
  return <ToggleContext.Provider value={{ visible, toggle: () => setVisible(v => !v) }}><BrowserContext.Provider value={native ? open : null}><MarkdownPanelContext.Provider value={markdownPanel}>
    <div className="browser-workspace" ref={workspace}><div className="browser-app">{children}</div>
    {visible && <><div className="browser-divider" role="separator" aria-label="Resize browser pane" aria-orientation="vertical" aria-valuemin={25} aria-valuemax={75} aria-valuenow={Math.round(browserWidth)} tabIndex={0}
      onPointerDown={e => {
        if (e.button !== 0) return;
        e.preventDefault();
        setResizing(true);
        drag.current = { pointer: e.pointerId, x: e.clientX, width: browserWidth };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={e => {
        const start = drag.current;
        const total = workspace.current?.getBoundingClientRect().width;
        if (start && start.pointer === e.pointerId && total) changeWidth(start.width - (e.clientX - start.x) / total * 100);
      }}
      onPointerUp={e => { if (drag.current?.pointer === e.pointerId) { drag.current = null; setResizing(false); e.currentTarget.releasePointerCapture(e.pointerId); } }}
      onPointerCancel={() => { drag.current = null; setResizing(false); }} onLostPointerCapture={() => { drag.current = null; setResizing(false); }}
      onDoubleClick={() => changeWidth(46)}
      onKeyDown={e => {
        const value = e.key === 'ArrowLeft' ? browserWidth + 2 : e.key === 'ArrowRight' ? browserWidth - 2 : e.key === 'Home' ? 25 : e.key === 'End' ? 75 : null;
        if (value !== null) { e.preventDefault(); changeWidth(value); }
      }}
    /><aside className="browser-panel" aria-label={markdown === undefined ? 'Browser' : 'Markdown'} style={{ width: `${browserWidth}%` }}>
      {markdown !== undefined ? <MarkdownPanel key={markdown} threadId={threadId} href={markdown} onClose={() => setVisible(false)}/> : <>
      <div className="browser-toolbar"><strong>Browser</strong><label>Session <select aria-label="Browser session" value={profile} onChange={e => { setProfile(e.target.value); setError(''); }}>{profiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label><button onClick={() => setAdding(v => !v)}>New session</button><button aria-label="Close browser" onClick={() => setVisible(false)}>×</button></div>
      {adding && <form className="browser-toolbar" onSubmit={e => { e.preventDefault(); add(); }}><input aria-label="New session name" placeholder="Admin, User, Work…" value={newName} onChange={e => setNewName(e.target.value)} maxLength={60}/><button type="submit" disabled={!newName.trim()}>Create</button></form>}
      <form className="browser-toolbar" onSubmit={e => { e.preventDefault(); try { const u = new URL(address); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); open(u.href); } catch { setError('Enter a complete http:// or https:// URL.'); } }}>
        <button type="button" aria-label="Back" disabled={!url} onClick={() => act('back')}>←</button><button type="button" aria-label="Forward" disabled={!url} onClick={() => act('forward')}>→</button><button type="button" aria-label="Reload" disabled={!url} onClick={() => act('reload')}>↻</button><button type="button" className="browser-external" aria-label="Open current page in default browser" title="Open current page in default browser" disabled={!url || !safeExternalUrl(url)} onClick={openCurrentExternally}><ExternalLink size={14} aria-hidden="true" /></button><input id="browser-address" aria-label="Browser address" placeholder="http://localhost:3000" value={address} onChange={e => setAddress(e.target.value)}/><button type="submit">Go</button>
      </form>
      <div className="browser-toolbar browser-hint"><span>{projectId ? "The Project session keeps logins across this project's threads. Other sessions stay separate." : 'Logins stay separate in each session.'}</span><button disabled={!address} onClick={() => void openUrl(address).catch(e => setError(String(e)))}>Open externally</button></div>
      {error && <p className="browser-error" role="alert">{error}</p>}
      {probeError && <p className="browser-error" role="alert">{probeError}</p>}
      <div className={down ? 'browser-surface browser-surface-down' : 'browser-surface'} ref={area}>
        {!url && <p>Open a link in a conversation or enter a URL above. Sign in once per session to keep accounts separate.</p>}
        {down && <div className="browser-down" role="status">
          <h2>Nothing is running on localhost:{down.port}</h2>
          <p>The server for this preview is not running.</p>
          {serverPort(server) !== down.port && !starting && <p>Ask the agent to start it again, or set up a dev server in Project settings.</p>}
          {starting && <p>Starting server…</p>}
          {serverError && <p className="browser-down-error" role="alert">{serverError}</p>}
          <div className="browser-down-actions">
            {serverPort(server) === down.port && !starting && <button type="button" onClick={() => void startServer()}>Start server</button>}
            <button type="button" disabled={starting} onClick={() => { setServerError(''); void loadServer(); void probe(); }}>Retry</button>
          </div>
        </div>}
      </div>
      </>}
    </aside></>}
    </div>
  </MarkdownPanelContext.Provider></BrowserContext.Provider></ToggleContext.Provider>;
}
