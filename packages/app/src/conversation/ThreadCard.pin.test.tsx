import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolActivity } from './ToolActivity';
import { ThreadCard } from './ThreadCard';
import { CompletionCards } from './CompletionCards';
import { ThreadLinksContext, ThreadLinksProvider, type ThreadLinks } from './ThreadLinksContext';

afterEach(cleanup);

const call = (id: string) => ({ id: `u${id}`, role: 'tool', text: JSON.stringify({ type: 'tool_use', id, name: 'mcp__freddai__freddai_start_task', input: {} }) });
const result = (id: string, content: string) => ({ id: `r${id}`, role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: id, content }) });
const started = (id: string, thread: string, title: string) => [call(id), result(id, JSON.stringify({ thread, project: 'web', title }))];
const one = started('t1', 'th1', 'Fix login');
const links = (pinned: Record<string, boolean>, extra: Partial<ThreadLinks> = {}): ThreadLinks => ({
  openThread: vi.fn(), setPinned: vi.fn(),
  threadInfo: id => id in pinned ? { title: id === 'th1' ? 'Fix login' : 'Other task', status: 'running', pinned: pinned[id] } : undefined, ...extra,
});

describe('Project task card pin', () => {
  it('shows Pin task, unpressed, for an unpinned thread and pins without opening it', () => {
    const value = links({ th1: false });
    render(<ThreadLinksContext.Provider value={value}><ToolActivity messages={one} /></ThreadLinksContext.Provider>);
    const pin = screen.getByRole('button', { name: 'Pin task' });
    expect(pin.getAttribute('aria-pressed')).toBe('false');
    expect(pin.getAttribute('title')).toBe('Pin task');
    expect(pin.closest('button.thread-card')).toBeNull();
    fireEvent.click(pin);
    expect(value.setPinned).toHaveBeenCalledWith('th1', true);
    expect(value.openThread).not.toHaveBeenCalled();
  });
  it('shows Unpin task for a pinned thread and unpins', () => {
    const value = links({ th1: true });
    render(<ThreadLinksContext.Provider value={value}><ToolActivity messages={one} /></ThreadLinksContext.Provider>);
    const pin = screen.getByRole('button', { name: 'Unpin task' });
    expect(pin.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(pin);
    expect(value.setPinned).toHaveBeenCalledWith('th1', false);
    expect(value.openThread).not.toHaveBeenCalled();
  });
  it('still opens the thread from the card body', () => {
    const value = links({ th1: false });
    render(<ThreadLinksContext.Provider value={value}><ToolActivity messages={one} /></ThreadLinksContext.Provider>);
    fireEvent.click(screen.getByRole('button', { name: /Open thread: Fix login/ }));
    expect(value.openThread).toHaveBeenCalledWith('th1');
    expect(value.setPinned).not.toHaveBeenCalled();
  });
  it('shows no pin on cards without pinnable, such as completion cards', () => {
    const value = links({ th1: false, 'aaaaaaaa-1111': false });
    render(<ThreadLinksContext.Provider value={value}><ThreadCard threadId="th1" label="Done" /></ThreadLinksContext.Provider>);
    expect(screen.getByRole('button', { name: /Open thread/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^(Pin|Unpin) task$/ })).toBeNull();
    cleanup();
    render(<ThreadLinksContext.Provider value={value}><CompletionCards notices={[{ id: 'n', prompt: 'Light notice (not a user message): finished\n- Saved result (aaaaaaaa-1111) ended done' }]} /></ThreadLinksContext.Provider>);
    expect(screen.getByRole('button', { name: /Open thread/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^(Pin|Unpin) task$/ })).toBeNull();
  });
  it('shows no pin without setPinned, for unknown threads, or on held and error cards', () => {
    const { unmount } = render(<ThreadLinksContext.Provider value={links({ th1: false }, { setPinned: undefined })}><ToolActivity messages={one} /></ThreadLinksContext.Provider>);
    expect(screen.queryByRole('button', { name: /task$/ })).toBeNull();
    unmount();
    const unknown = render(<ThreadLinksContext.Provider value={links({})}><ToolActivity messages={one} /></ThreadLinksContext.Provider>);
    expect(screen.queryByRole('button', { name: /^(Pin|Unpin) task$/ })).toBeNull();
    unknown.unmount();
    const held = [call('t1'), result('t1', '{"ok":true,"held":true,"proposal_id":"p"}')];
    const heldView = render(<ThreadLinksContext.Provider value={links({ th1: false })}><ToolActivity messages={held} /></ThreadLinksContext.Provider>);
    expect(screen.queryByRole('button', { name: /^(Pin|Unpin) task$/ })).toBeNull();
    heldView.unmount();
    const err = [call('t1'), result('t1', '{"ok":false,"error":"No such project"}')];
    render(<ThreadLinksContext.Provider value={links({ th1: false })}><ToolActivity messages={err} /></ThreadLinksContext.Provider>);
    expect(screen.queryByRole('button', { name: /^(Pin|Unpin) task$/ })).toBeNull();
  });
  it('pins only the card that was clicked when two tasks are shown', () => {
    const value = links({ th1: false, th2: false });
    render(<ThreadLinksContext.Provider value={value}><ToolActivity messages={[...started('t1', 'th1', 'Fix login'), ...started('t2', 'th2', 'Other task')]} /></ThreadLinksContext.Provider>);
    const pins = screen.getAllByRole('button', { name: 'Pin task' });
    expect(pins).toHaveLength(2);
    fireEvent.click(pins[1]);
    expect(value.setPinned).toHaveBeenCalledTimes(1);
    expect(value.setPinned).toHaveBeenCalledWith('th2', true);
  });
  it('the provider reports the live pinned state and forwards setPinned', () => {
    const setPinned = vi.fn();
    const view = render(<ThreadLinksProvider threads={[{ id: 'th1', project: 'web', title: 'Fix login', status: 'running', pinned: true }]} projects={[{ id: 'web', name: 'Web' }]} onOpen={vi.fn()} setPinned={setPinned}><ToolActivity messages={one} /></ThreadLinksProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Unpin task' }));
    expect(setPinned).toHaveBeenCalledWith('th1', false);
    view.rerender(<ThreadLinksProvider threads={[{ id: 'th1', project: 'web', title: 'Fix login', status: 'running' }]} projects={[{ id: 'web', name: 'Web' }]} onOpen={vi.fn()} setPinned={setPinned}><ToolActivity messages={one} /></ThreadLinksProvider>);
    expect(screen.getByRole('button', { name: 'Pin task' }).getAttribute('aria-pressed')).toBe('false');
  });
});
