import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(cleanup);
import { ToolActivity } from './ToolActivity';
import { ThreadLinksContext, ThreadLinksProvider } from './ThreadLinksContext';

describe('tool output memory', () => {
  it('mounts output only while both disclosures are open', async () => {
    const text = 'large tool output '.repeat(10000);
    const { container } = render(<ToolActivity messages={[{ id: 'one', role: 'tool', text }]} />);
    expect(container.querySelector('pre')).toBeNull();
    const group = container.querySelector('details')!;
    group.open = true; fireEvent(group, new Event('toggle'));
    const call = await screen.findByText('Call 1');
    expect(container.querySelector('pre')).toBeNull();
    const detail = call.closest('details')!;
    detail.open = true; fireEvent(detail, new Event('toggle'));
    await waitFor(() => expect(container.querySelector('pre')?.textContent).toBe(text));
    detail.open = false; fireEvent(detail, new Event('toggle'));
    await waitFor(() => expect(container.querySelector('pre')).toBeNull());
    group.open = false; fireEvent(group, new Event('toggle'));
    await waitFor(() => expect(screen.queryByText('Call 1')).toBeNull());
  });
});

describe('delegated project thread cards', () => {
  const messages = [
    { id: 'u', role: 'tool', text: JSON.stringify({ type: 'tool_use', id: 't1', name: 'mcp__freddai__freddai_start_task', input: {} }) },
    { id: 'r', role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: '{"thread":"th1"}' }] }) },
  ];
  it('shows a live card outside the collapsed details that opens the thread', () => {
    const openThread = vi.fn();
    render(<ThreadLinksContext.Provider value={{ openThread, threadInfo: () => ({ title: 'Fix login', projectName: 'Web', status: 'running' }) }}><ToolActivity messages={messages} /></ThreadLinksContext.Provider>);
    expect(screen.getByText('Fix login')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Open thread: Fix login/ }).textContent).toContain('WebModel not recorded');
    expect(screen.getByText('Running')).toBeTruthy();
    expect(screen.getByText('Project task')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Open thread: Fix login/ }));
    expect(openThread).toHaveBeenCalledWith('th1');
  });
  it('uses the destination from a Codex result until the thread arrives, then shows its live title and status', () => {
    const onOpen = vi.fn();
    const projects = [{ id: 'work', name: 'Freddai' }];
    const messages = [{ id: 'r', role: 'tool', text: JSON.stringify({
      type: 'mcpToolCall', tool: 'freddai_start_task', status: 'completed',
      result: { structuredContent: { thread: 'actual-id', project: 'work', title: 'Check the call', status: 'starting' } },
    }) }];
    const { rerender } = render(<ThreadLinksProvider threads={[]} projects={projects} onOpen={onOpen}><ToolActivity messages={messages} /></ThreadLinksProvider>);
    const card = screen.getByRole('button', { name: 'Open thread: Check the call' });
    expect(card.textContent).toContain('Freddai');
    fireEvent.click(card);
    expect(onOpen).toHaveBeenCalledWith('actual-id');
    const threads = [{ id: 'actual-id', project: 'work', title: 'Verify call navigation', status: 'running' }];
    rerender(<ThreadLinksProvider threads={threads} projects={projects} onOpen={onOpen}><ToolActivity messages={messages} /></ThreadLinksProvider>);
    expect(screen.getByRole('button', { name: 'Open thread: Verify call navigation' }).textContent).toContain('Running');
  });
  it('shows the destination project and the delegated model, or says the model is unavailable', () => {
    const resultMessages = [messages[0], { id: 'r', role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: '{"thread":"th1","project":"web","title":"Fix login"}' }] }) }];
    const projects = [{ id: 'web', name: 'Web' }];
    const known = render(<ThreadLinksProvider threads={[{ id: 'th1', project: 'web', title: 'Fix login', status: 'running' }]} projects={projects} onOpen={vi.fn()} modelLabel={() => 'Claude · RS Luc · Smart'}><ToolActivity messages={resultMessages} /></ThreadLinksProvider>);
    expect(screen.getByRole('button', { name: /Open thread: Fix login/ }).textContent).toContain('WebClaude · RS Luc · Smart');
    expect(screen.getByTestId('thread-card-model').getAttribute('data-model-known')).toBe('true');
    known.unmount();
    const absent = render(<ThreadLinksProvider threads={[]} projects={projects} onOpen={vi.fn()} modelLabel={() => 'Claude · RS Luc · Smart'}><ToolActivity messages={resultMessages} /></ThreadLinksProvider>);
    expect(screen.getByRole('button', { name: /Open thread: Fix login/ }).textContent).toContain('WebModel not recorded');
    expect(screen.getByTestId('thread-card-model').getAttribute('data-model-known')).toBe('false');
    absent.unmount();
    const unknown = render(<ThreadLinksProvider threads={[{ id: 'th1', project: 'web', title: 'Fix login', status: 'running' }]} projects={projects} onOpen={vi.fn()} modelLabel={() => undefined}><ToolActivity messages={resultMessages} /></ThreadLinksProvider>);
    expect(screen.getByTestId('thread-card-model').textContent).toBe('Model not recorded');
    unknown.unmount();
  });
  it('shows no model text on error or held cards', () => {
    const err = [messages[0], { id: 'r', role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: 't1', content: '{"ok":false,"error":"No such project"}' }) }];
    const view = render(<ThreadLinksProvider threads={[]} projects={[]} onOpen={vi.fn()} modelLabel={() => 'X'}><ToolActivity messages={err} /></ThreadLinksProvider>);
    expect(screen.queryByTestId('thread-card-model')).toBeNull();
    expect(screen.queryByText('Model not recorded')).toBeNull();
    view.unmount();
  });
  it('renders a failed card for a start error and nothing extra when held', () => {
    const err = [messages[0], { id: 'r', role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: 't1', content: '{"ok":false,"error":"No such project"}' }) }];
    const { unmount } = render(<ToolActivity messages={err} />);
    expect(screen.getByText('No such project')).toBeTruthy();
    expect(screen.getByText('Failed')).toBeTruthy();
    unmount();
    const held = [messages[0], { id: 'r', role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: 't1', content: '{"ok":true,"held":true,"proposal_id":"p"}' }) }];
    const { container } = render(<ToolActivity messages={held} />);
    expect(container.querySelector('.thread-card')).toBeNull();
  });
});
