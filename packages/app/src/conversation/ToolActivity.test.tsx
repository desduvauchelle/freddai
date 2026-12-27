import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(cleanup);
import { RecoveredStartsContext, ToolActivity } from './ToolActivity';
import { recoveredStarts } from './startTask';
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

describe('a launch that was retried shows one card', () => {
  const REFUSED = 'Not started: no allowed agent has a recent usage reading above its reserve';
  const call = (id: string, input: Record<string, unknown>, payload: unknown, isError = false) => [
    { id, role: 'tool', text: JSON.stringify({ type: 'tool_use', id, name: 'mcp__freddai__freddai_start_task', input }) },
    { id: `r-${id}`, role: 'tool', text: JSON.stringify({ type: 'tool_result', tool_use_id: id, is_error: isError, content: [{ type: 'text', text: JSON.stringify(payload) }] }) },
  ];
  const prompt = 'Fix history scrolling';
  const first = call('a', { prompt, request_id: 'one' }, { ok: false, error: REFUSED }, true);
  const second = call('b', { prompt, request_id: 'one', account: 'lc' }, { ok: false, error: 'request_id was already used with different arguments' }, true);
  const third = call('c', { prompt, request_id: 'two', account: 'lc' }, { thread: 'th1', title: 'Fix history scrolling' });
  const links = { openThread: vi.fn(), threadInfo: () => ({ title: 'Fix history scrolling', projectName: 'Freddai', status: 'done' as const }) };

  it('drops the cards of the tries that did not start once the launch started, across tool groups', () => {
    const all = recoveredStarts([...first, ...second, ...third]);
    const { container } = render(<ThreadLinksContext.Provider value={links}><RecoveredStartsContext.Provider value={all}>
      <ToolActivity resultsOnly messages={first} /><ToolActivity resultsOnly messages={second} /><ToolActivity resultsOnly messages={third} />
    </RecoveredStartsContext.Provider></ThreadLinksContext.Provider>);
    expect(screen.queryByText('Task did not start')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getAllByText('Project task')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Open thread: Fix history scrolling/ })).toBeTruthy();
    const recovered = container.querySelector('details.launch-recovered')!;
    expect(recovered.querySelector('summary')!.textContent).toBe('Started after 2 attempts that did not start');
    expect([...recovered.querySelectorAll('li')].map(li => li.textContent)).toEqual([REFUSED, 'This start was mistaken for an earlier one.']);
    expect(recovered.hasAttribute('open')).toBe(false);
  });
  it('keeps the tries as a diagnostic in Master Chief, where the started card is hidden', () => {
    const all = recoveredStarts([...first, ...third]);
    const { container } = render(<ThreadLinksContext.Provider value={links}><RecoveredStartsContext.Provider value={all}>
      <ToolActivity resultsOnly hideLaunches messages={first} /><ToolActivity resultsOnly hideLaunches messages={third} />
    </RecoveredStartsContext.Provider></ThreadLinksContext.Provider>);
    expect(screen.queryByText('Project task')).toBeNull();
    expect(container.querySelector('details.launch-recovered summary')!.textContent).toBe('Started after 1 attempt that did not start');
  });
  it('shows the retry the host made inside one call', () => {
    const one = call('h', { prompt }, { thread: 'th1', title: 'Fix history scrolling', retry: { reason: 'Agent process could not be created', request_id: 'x-retry-1' } });
    const { container } = render(<ThreadLinksContext.Provider value={links}><ToolActivity resultsOnly hideLaunches messages={one} /></ThreadLinksContext.Provider>);
    expect(screen.queryByText('Task did not start')).toBeNull();
    expect(container.querySelector('details.launch-recovered summary')!.textContent).toBe('Started after 1 attempt that did not start');
    expect(container.querySelector('details.launch-recovered li')!.textContent).toBe('Agent process could not be created');
  });
  it('gives a plain reason on a card, and says that the retry failed too', () => {
    const lost = call('p', { prompt }, { ok: false, error: 'Master Chief cannot delegate a task to itself; pick another project.' }, true);
    const twice = call('q', { prompt: 'Other' }, { ok: false, error: 'Account was removed. First attempt: request_id q was already used by {x} (Freddai tried twice; nothing is running)' }, true);
    render(<ToolActivity resultsOnly messages={[...lost, ...twice]} />);
    expect(screen.getByText('No project was chosen for this task.')).toBeTruthy();
    expect(screen.queryByText(/delegate|request_id/)).toBeNull();
    expect(screen.getByText(/Freddai tried twice\.$/)).toBeTruthy();
  });
  it('names a removed agent plainly, on a line that is never cut off', () => {
    const gone = call('r', { prompt }, { ok: false, error: 'The selected account no longer exists. Choose another explicitly. (Freddai tried twice; nothing is running)' }, true);
    render(<ToolActivity resultsOnly messages={gone} />);
    expect(screen.getByText('The chosen agent is not available. Freddai tried twice.').className).toContain('thread-card-reason');
  });
  it('still shows the card and the reason of a launch that never started, and of a different task', () => {
    const other = call('d', { prompt: 'Rebuild the docs site' }, { ok: false, error: REFUSED }, true);
    const all = recoveredStarts([...other, ...third]);
    render(<ThreadLinksContext.Provider value={links}><RecoveredStartsContext.Provider value={all}>
      <ToolActivity resultsOnly hideLaunches messages={other} /><ToolActivity resultsOnly hideLaunches messages={third} />
    </RecoveredStartsContext.Provider></ThreadLinksContext.Provider>);
    expect(screen.getByText('Task did not start')).toBeTruthy();
    expect(screen.getByText(REFUSED)).toBeTruthy();
  });
});
