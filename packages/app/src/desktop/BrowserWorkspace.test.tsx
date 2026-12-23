import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { BrowserWorkspace, readBrowserProfiles } from './BrowserWorkspace';
import { MessageMarkdown } from '../conversation/MessageMarkdown';
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn().mockResolvedValue(null) }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn() }));
class Resize { observe() {} disconnect() {} }
vi.stubGlobal('ResizeObserver', Resize);
type Handler = (args: Record<string, unknown>) => unknown;
/** Route the invoke mock by command; unknown commands resolve null (browser_view). Local servers listen unless overridden. */
function route(handlers: Record<string, Handler> = {}) {
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    const handler = handlers[cmd] ?? (cmd === 'preview_port_listening' ? () => ({ listening: true }) : () => null);
    return handler((args ?? {}) as Record<string, unknown>);
  });
}
beforeEach(() => route());
afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllMocks(); });
it('opens conversation links in the pane and persists distinct named sessions without changing the link', async () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 600, y: 150, width: 450, height: 500 } as DOMRect);
  render(<BrowserWorkspace><MessageMarkdown text="http://localhost:3000" /></BrowserWorkspace>);
  fireEvent.click(screen.getByRole('link'));
  expect(screen.getByRole('complementary', { name: 'Browser' })).toBeTruthy();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'navigate', profile: 'default', url: 'http://localhost:3000' })));
  fireEvent.click(screen.getByRole('button', { name: 'New session' }));
  fireEvent.change(screen.getByLabelText('New session name'), { target: { value: 'Admin' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  const saved = readBrowserProfiles();
  expect(saved.map(p => p.name)).toEqual(['Personal', 'Admin']);
  expect(saved[1].id).not.toBe('default');
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'hide', profile: 'default' })));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'show', profile: saved[1].id })));
  fireEvent.click(screen.getByRole('button', { name: 'Close browser' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'hide', profile: saved[1].id })));
  vi.restoreAllMocks();
});
it('recovers safely from invalid stored session preferences', () => {
  localStorage.setItem('freddai.browser.sessions.v1', '[{"id":42}]');
  expect(readBrowserProfiles()).toEqual([{ id: 'default', name: 'Personal' }]);
});
it('keeps pages, visibility, and native sessions isolated when switching threads', async () => {
  const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 600, y: 150, width: 450, height: 500 } as DOMRect);
  const pane = (id: string) => <BrowserWorkspace key={id} threadId={id}><MessageMarkdown text="http://localhost:3000" /></BrowserWorkspace>;
  const view = render(pane('thread-a'));
  fireEvent.click(screen.getByRole('link'));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'navigate', profile: 'thread:thread-a:default' })));
  view.rerender(pane('thread-b'));
  expect(screen.queryByRole('complementary', { name: 'Browser' })).toBeNull();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'hide', profile: 'thread:thread-a:default' })));
  fireEvent.click(screen.getByRole('link'));
  fireEvent.change(screen.getByLabelText('Browser address'), { target: { value: 'https://example.com/' } });
  fireEvent.click(screen.getByRole('button', { name: /^Go$/ }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'navigate', profile: 'thread:thread-b:default', url: 'https://example.com/' })));
  view.rerender(pane('thread-a'));
  expect((screen.getByLabelText('Browser address') as HTMLInputElement).value).toBe('http://localhost:3000');
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'show', profile: 'thread:thread-a:default' })));
  fireEvent.click(screen.getByRole('button', { name: 'Close browser' }));
  view.rerender(pane('thread-b'));
  expect((screen.getByLabelText('Browser address') as HTMLInputElement).value).toBe('https://example.com/');
  view.rerender(pane('thread-a'));
  expect(screen.queryByRole('complementary', { name: 'Browser' })).toBeNull();
  bounds.mockRestore();
});
it('resizes from the divider, clamps widths, and remembers the preference', () => {
  // jsdom does not provide pointer events or pointer capture.
  vi.stubGlobal('PointerEvent', MouseEvent);
  HTMLElement.prototype.setPointerCapture = vi.fn();
  HTMLElement.prototype.releasePointerCapture = vi.fn();
  const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 1000 } as DOMRect);
  const view = render(<BrowserWorkspace threadId="resize-test"><MessageMarkdown text="http://localhost:3000" /></BrowserWorkspace>);
  fireEvent.click(screen.getByRole('link'));
  const divider = screen.getByRole('separator', { name: 'Resize browser pane' });
  const panel = screen.getByRole('complementary', { name: 'Browser' });
  fireEvent.pointerDown(divider, { button: 0, clientX: 540 });
  fireEvent.pointerMove(divider, { clientX: 340 });
  expect(panel.style.width).toBe('66%');
  fireEvent.pointerMove(divider, { clientX: -500 });
  expect(panel.style.width).toBe('75%');
  fireEvent.pointerUp(divider);
  fireEvent.keyDown(divider, { key: 'Home' });
  expect(panel.style.width).toBe('25%');
  fireEvent.keyDown(divider, { key: 'ArrowLeft' });
  expect(panel.style.width).toBe('27%');
  view.unmount();
  render(<BrowserWorkspace threadId="resize-test" >Conversation</BrowserWorkspace>);
  expect(screen.getByRole('complementary', { name: 'Browser' }).style.width).toBe('27%');
  fireEvent.doubleClick(screen.getByRole('separator'));
  expect(localStorage.getItem('freddai.browser.width.v1')).toBe('46');
  bounds.mockRestore();
  vi.unstubAllGlobals();
  vi.stubGlobal('ResizeObserver', Resize);
});

it('shows a native preview inside its own dialog but hides it behind another dialog', async () => {
  const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 600, y: 150, width: 450, height: 500 } as DOMRect);
  render(<div role="dialog"><BrowserWorkspace threadId="sheet-preview"><MessageMarkdown text="http://localhost:3000" /></BrowserWorkspace></div>);
  fireEvent.click(screen.getByRole('link'));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'navigate', profile: 'thread:sheet-preview:default' })));
  const blocking = document.createElement('div'); blocking.setAttribute('role', 'dialog'); document.body.append(blocking);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'hide', profile: 'thread:sheet-preview:default' })));
  blocking.remove();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'show', profile: 'thread:sheet-preview:default' })));
  bounds.mockRestore();
});

it('releases the native drop surface when navigation collapses the browser host', async () => {
  const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockReturnValue({ x: 600, y: 150, width: 450, height: 500 } as DOMRect);
  const pane = (hidden: boolean) => <section hidden={hidden}><BrowserWorkspace threadId="drop-routing"><MessageMarkdown text="http://localhost:3000" /></BrowserWorkspace>{hidden && <aside>New thread</aside>}</section>;
  const view = render(pane(false));
  fireEvent.click(screen.getByRole('link'));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'navigate' })));
  bounds.mockReturnValue({ x: 0, y: 0, width: 0, height: 0 } as DOMRect);
  view.rerender(pane(true));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'hide', bounds: null })));
  bounds.mockRestore();
});

const box = () => vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 600, y: 150, width: 450, height: 500 } as DOMRect);
const browserCalls = (action: string) => vi.mocked(invoke).mock.calls.filter(([cmd, args]) => cmd === 'browser_view' && (args as { action: string }).action === action);

it('defaults to the shared Project session when the thread belongs to a project', async () => {
  const bounds = box();
  render(<BrowserWorkspace threadId="proj-thread" projectId="p1"><MessageMarkdown text="http://localhost:3000" /></BrowserWorkspace>);
  fireEvent.click(screen.getByRole('link'));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'navigate', profile: 'project:p1:default', url: 'http://localhost:3000' })));
  const select = screen.getByLabelText('Browser session') as HTMLSelectElement;
  expect([...select.options].map(o => o.text)).toEqual(['Project', 'Personal']);
  expect(screen.getByText("The Project session keeps logins across this project's threads. Other sessions stay separate.")).toBeTruthy();
  // The per-thread session stays selectable.
  fireEvent.change(select, { target: { value: 'default' } });
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'show', profile: 'thread:proj-thread:default' })));
  bounds.mockRestore();
});

it('keeps per-thread sessions when the thread has no project', async () => {
  const bounds = box();
  render(<BrowserWorkspace threadId="loose-thread"><MessageMarkdown text="http://localhost:3000" /></BrowserWorkspace>);
  fireEvent.click(screen.getByRole('link'));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('browser_view', expect.objectContaining({ action: 'navigate', profile: 'thread:loose-thread:default' })));
  expect([...(screen.getByLabelText('Browser session') as HTMLSelectElement).options].map(o => o.text)).toEqual(['Personal']);
  expect(screen.getByText('Logins stay separate in each session.')).toBeTruthy();
  expect(vi.mocked(invoke).mock.calls.some(([, args]) => String((args as { profile?: string })?.profile).startsWith('project:'))).toBe(false);
  bounds.mockRestore();
});

it('shows a dark failure state and hides the native view when nothing listens on a loopback port', async () => {
  const bounds = box();
  route({ preview_port_listening: () => ({ listening: false }) });
  render(<BrowserWorkspace threadId="down-thread"><MessageMarkdown text="http://localhost:4321/app" /></BrowserWorkspace>);
  fireEvent.click(screen.getByRole('link'));
  expect(await screen.findByText('Nothing is running on localhost:4321')).toBeTruthy();
  expect(screen.getByText('The server for this preview is not running.')).toBeTruthy();
  expect(screen.getByText('Ask the agent to start it again, or set up a dev server in Project settings.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Start server' })).toBeNull();
  expect(invoke).toHaveBeenCalledWith('preview_port_listening', { port: 4321 });
  await waitFor(() => expect(invoke).toHaveBeenLastCalledWith('browser_view', expect.objectContaining({ action: 'hide', profile: 'thread:down-thread:default' })));
  // Retry once the server is back: the page reloads and the native view returns.
  route({ preview_port_listening: () => ({ listening: true }) });
  const navigations = browserCalls('navigate').length;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.queryByText('Nothing is running on localhost:4321')).toBeNull());
  await waitFor(() => expect(browserCalls('navigate').length).toBeGreaterThan(navigations));
  bounds.mockRestore();
});

it('starts the project dev server, waits for the port, then shows and reloads the page', async () => {
  const bounds = box();
  let started = false;
  let probesAfterStart = 0;
  route({
    preview_port_listening: () => ({ listening: started && ++probesAfterStart > 1 }),
    project_server_status: () => ({ configured: true, state: started ? 'starting' : 'stopped', port: 5173, command: 'pnpm dev' }),
    project_server_start: () => { started = true; return { configured: true, state: 'starting', port: 5173 }; },
  });
  render(<BrowserWorkspace threadId="start-thread" projectId="p2"><MessageMarkdown text="http://127.0.0.1:5173/" /></BrowserWorkspace>);
  fireEvent.click(screen.getByRole('link'));
  fireEvent.click(await screen.findByRole('button', { name: 'Start server' }));
  expect(invoke).toHaveBeenCalledWith('project_server_start', { project: 'p2' });
  expect(await screen.findByText('Starting server…')).toBeTruthy();
  const navigations = browserCalls('navigate').length;
  await waitFor(() => expect(screen.queryByText('Nothing is running on localhost:5173')).toBeNull(), { timeout: 4000 });
  await waitFor(() => expect(browserCalls('navigate').length).toBeGreaterThan(navigations));
  expect(invoke).toHaveBeenLastCalledWith('browser_view', expect.objectContaining({ action: 'navigate', profile: 'project:p2:default', url: 'http://127.0.0.1:5173/' }));
  bounds.mockRestore();
});

it('shows the detail of a rejected server start', async () => {
  const bounds = box();
  route({
    preview_port_listening: () => ({ listening: false }),
    project_server_status: () => ({ configured: true, state: 'stopped', port: 8080 }),
    project_server_start: () => { throw 'project_server_spawn_failed: pnpm: command not found'; },
  });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  render(<BrowserWorkspace threadId="reject-thread" projectId="p3"><MessageMarkdown text="http://localhost:8080" /></BrowserWorkspace>);
  fireEvent.click(screen.getByRole('link'));
  fireEvent.click(await screen.findByRole('button', { name: 'Start server' }));
  expect(await screen.findByText('project_server_spawn_failed: pnpm: command not found')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Start server' })).toBeTruthy();
  expect(log).toHaveBeenCalled();
  log.mockRestore();
  bounds.mockRestore();
});

it('shows a failed probe instead of swallowing it', async () => {
  const bounds = box();
  route({ preview_port_listening: () => { throw 'Command preview_port_listening not found'; } });
  render(<BrowserWorkspace threadId="probe-error-thread"><MessageMarkdown text="http://localhost:3000" /></BrowserWorkspace>);
  fireEvent.click(screen.getByRole('link'));
  expect(await screen.findByText('Command preview_port_listening not found')).toBeTruthy();
  bounds.mockRestore();
});

it('opens the page the panel shows in the default browser, keeping query and fragment', async () => {
  const { openUrl } = await import('@tauri-apps/plugin-opener');
  vi.mocked(openUrl).mockResolvedValue(undefined);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ x: 600, y: 150, width: 450, height: 500 } as DOMRect);
  render(<BrowserWorkspace><MessageMarkdown text="http://127.0.0.1:5020/host-new/7UHC9L?page=questions#frag" /></BrowserWorkspace>);
  fireEvent.click(screen.getByRole('link'));
  const button = screen.getByRole('button', { name: 'Open current page in default browser' }) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  expect(openUrl).toHaveBeenCalledWith('http://127.0.0.1:5020/host-new/7UHC9L?page=questions#frag');
  vi.restoreAllMocks();
});
