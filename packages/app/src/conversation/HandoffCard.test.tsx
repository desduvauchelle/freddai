import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HandoffSummary } from '@freddai/shared/agent/types';
import { HandoffCard } from './HandoffCard';
import { ThreadHandoffCard } from './ThreadHandoffCard';
import { handoffAge, handoffTitle, selectThreadHandoff, threadsWithHandoff } from './handoff';
afterEach(cleanup);

const NOW = 1_800_000_000_000;
const h = (over: Partial<HandoffSummary> = {}): HandoffSummary => ({ id: 'h1', thread: 't1', reason: 'captcha', url: 'https://accounts.example.com/login?x=1', created_at: NOW - 2 * 60_000, state: 'waiting', note: 'Blocked by a CAPTCHA', ...over });

describe('HandoffCard', () => {
  it.each([
    ['captcha', 'Freddai needs you to solve a CAPTCHA'],
    ['two_factor', 'Freddai needs you to enter your two-factor code'],
    ['login', 'Freddai needs you to sign in'],
    ['other', 'Freddai needs you to take over'],
  ] as const)('renders the %s title', (reason, title) => {
    render(<HandoffCard handoff={h({ reason })} now={NOW} onResolve={vi.fn()} />);
    expect(screen.getByText(title)).toBeTruthy();
  });
  it('shows note, host (full URL on hover) and age', () => {
    render(<HandoffCard handoff={h()} now={NOW} onResolve={vi.fn()} />);
    expect(screen.getByText('Blocked by a CAPTCHA')).toBeTruthy();
    expect(screen.getByText('accounts.example.com').getAttribute('title')).toBe('https://accounts.example.com/login?x=1');
    expect(screen.getByText('waiting 2 min')).toBeTruthy();
  });
  it('"I\'ve done it" resolves done; Cancel asks for an optional note then resolves cancelled', async () => {
    const onResolve = vi.fn();
    render(<HandoffCard handoff={h()} now={NOW} onResolve={onResolve} />);
    await userEvent.click(screen.getByRole('button', { name: "I've done it" }));
    expect(onResolve).toHaveBeenCalledWith('done');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.type(screen.getByRole('textbox'), 'later');
    await userEvent.click(screen.getByRole('button', { name: 'Confirm cancel' }));
    expect(onResolve).toHaveBeenLastCalledWith('cancelled', 'later');
  });
  it('opens the page through onOpenPage and shows a failure', async () => {
    const onOpenPage = vi.fn().mockRejectedValue(new Error('no browser'));
    render(<HandoffCard handoff={h()} now={NOW} onResolve={vi.fn()} onOpenPage={onOpenPage} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open page' }));
    expect(onOpenPage).toHaveBeenCalledWith('https://accounts.example.com/login?x=1');
    expect((await screen.findByRole('alert')).textContent).toBe('no browser');
  });
  it('disables buttons while in flight or offline, and shows the error', () => {
    const { rerender } = render(<HandoffCard handoff={h()} now={NOW} resolving onResolve={vi.fn()} onOpenPage={vi.fn()} />);
    for (const name of ["I've done it", 'Cancel']) expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    rerender(<HandoffCard handoff={h()} now={NOW} disabled error="Mac unreachable" onResolve={vi.fn()} onOpenPage={vi.fn()} />);
    expect((screen.getByRole('button', { name: 'Open page' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toBe('Mac unreachable');
  });
  it('shows the re-checking state after a resolution', () => {
    render(<HandoffCard handoff={h()} now={NOW} resolved="done" onResolve={vi.fn()} />);
    expect(screen.getByRole('status').textContent).toBe('Agent is re-checking the page…');
    expect(screen.queryByRole('button', { name: "I've done it" })).toBeNull();
  });
});

describe('ThreadHandoffCard routing', () => {
  it('calls the injected resolver with the handoff id and keeps the card in re-check state', async () => {
    const resolve = vi.fn().mockResolvedValue(undefined);
    render(<ThreadHandoffCard threadId="t1" handoffs={[h()]} resolve={resolve} />);
    await userEvent.click(screen.getByRole('button', { name: "I've done it" }));
    expect(resolve).toHaveBeenCalledWith({ id: 'h1', outcome: 'done', note: undefined });
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('re-checking'));
  });
  it('cancel forwards the trimmed note', async () => {
    const resolve = vi.fn().mockResolvedValue(undefined);
    render(<ThreadHandoffCard threadId="t1" handoffs={[h()]} resolve={resolve} />);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.type(screen.getByRole('textbox'), '  nope ');
    await userEvent.click(screen.getByRole('button', { name: 'Confirm cancel' }));
    expect(resolve).toHaveBeenCalledWith({ id: 'h1', outcome: 'cancelled', note: 'nope' });
  });
  it('surfaces a failed resolve and re-enables the buttons', async () => {
    const resolve = vi.fn().mockRejectedValue(new Error('handoff_not_waiting'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<ThreadHandoffCard threadId="t1" handoffs={[h()]} resolve={resolve} />);
    await userEvent.click(screen.getByRole('button', { name: "I've done it" }));
    expect((await screen.findByRole('alert')).textContent).toBe('handoff_not_waiting');
    expect((screen.getByRole('button', { name: "I've done it" }) as HTMLButtonElement).disabled).toBe(false);
  });
  it('renders nothing for another thread', () => {
    const { container } = render(<ThreadHandoffCard threadId="t2" handoffs={[h()]} resolve={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });
});

describe('snapshot selectors', () => {
  it('selects the oldest waiting handoff for a thread only', () => {
    const list = [h({ id: 'new', created_at: 5 }), h({ id: 'old', created_at: 1 }), h({ id: 'other', thread: 't2' }), h({ id: 'gone', state: 'done', created_at: 0 })];
    expect(selectThreadHandoff(list, 't1')?.id).toBe('old');
    expect(selectThreadHandoff(list, 't3')).toBeNull();
    expect(selectThreadHandoff(undefined, 't1')).toBeNull();
    expect(selectThreadHandoff(list, null)).toBeNull();
  });
  it('lists threads with a waiting handoff', () => {
    expect([...threadsWithHandoff([h(), h({ id: 'x', thread: 't2', state: 'expired' }), h({ id: 'y', thread: null })])]).toEqual(['t1']);
  });
  it('formats titles and ages', () => {
    expect(handoffTitle('other')).toBe('Freddai needs you to take over');
    expect(handoffAge(NOW, NOW)).toBe('waiting less than a minute');
    expect(handoffAge(NOW - 125 * 60_000, NOW)).toBe('waiting 2 h');
  });
});
