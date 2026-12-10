import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { CommanderClient, CompanionClient } from '../companion';
import { disconnectedClient } from '../companion';
import { bindCommander, useCommanderData } from './useCommanderData';

const managerScope = { kind: 'manager' as const, projectId: 'p1', projectName: 'Alpha' };
const state = { project: { id: 'm1', name: 'Alpha manager', objective: null, account: null, model: null }, thread_id: null, manages: 'p1', status: { needs_you: 0, running: 0, done_today: 0 } };
const fake = (over: Partial<CommanderClient> = {}): CommanderClient => ({
  state: vi.fn(async () => null) as never, proposals: vi.fn(async () => []), todos: vi.fn(async () => []), notes: vi.fn(async () => []),
  respond: vi.fn(), saveTodo: vi.fn(), readNote: vi.fn(), writeNote: vi.fn(), deleteNote: vi.fn(), activity: vi.fn(async () => []), ensureManager: vi.fn(async () => state), ...over });
const clientOf = (commander: CommanderClient): CompanionClient => ({ ...disconnectedClient, commander });

describe('useCommanderData with a manager scope', () => {
  it('reports a manager that does not exist yet: null state, exists=false, loaded=true, no error', async () => {
    const commander = fake();
    const { result } = renderHook(() => useCommanderData(clientOf(commander), true, { scope: managerScope, lists: true }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current).toMatchObject({ state: null, exists: false, error: '', proposals: [], todos: [] });
    expect(commander.state).toHaveBeenCalledWith('p1');
    expect(commander.proposals).toHaveBeenCalledWith('p1');
    expect(commander.todos).toHaveBeenCalledWith('p1');
  });
  it('fetches the activity log only while asked to', async () => {
    const commander = fake({ activity: vi.fn(async () => [{ at: new Date().toISOString(), tool: 'freddai_start_task', args_summary: 'x', decision: 'executed', ok: true }]) });
    const { result, rerender } = renderHook(({ activity }) => useCommanderData(clientOf(commander), true, { scope: managerScope, activity }), { initialProps: { activity: false } });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(commander.activity).not.toHaveBeenCalled();
    rerender({ activity: true });
    await waitFor(() => expect(result.current.activity).toHaveLength(1));
    expect(commander.activity).toHaveBeenCalledWith({ limit: 200, project: 'p1' });
  });
  it('ensure() creates the manager once and the hook then reports it', async () => {
    const created = { ...state, thread_id: 't1' };
    let ensured = false;
    const commander = fake({ ensureManager: vi.fn(async () => { ensured = true; return created; }), state: vi.fn(async () => ensured ? created : null) as never });
    const { result } = renderHook(() => useCommanderData(clientOf(commander), true, { scope: managerScope }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    await act(async () => { await expect(result.current.ensure()).resolves.toEqual(created); });
    expect(commander.ensureManager).toHaveBeenCalledWith('p1');
    expect(result.current.state).toEqual(created);
    expect(result.current.exists).toBe(true);
  });
  it('shows a failing Mac loudly instead of an empty manager', async () => {
    const commander = fake({ state: vi.fn(async () => { throw new Error('Mac said no'); }) as never });
    const { result } = renderHook(() => useCommanderData(clientOf(commander), true, { scope: managerScope }));
    await waitFor(() => expect(result.current.error).toBe('Mac said no'));
    expect(result.current.loaded).toBe(false);
  });
  it('the Master Chief scope calls the client without a project, and bindCommander only scopes when asked', async () => {
    const commander = fake({ state: vi.fn(async () => state) as never });
    const { result } = renderHook(() => useCommanderData(clientOf(commander), true));
    await waitFor(() => expect(result.current.exists).toBe(true));
    expect(commander.state).toHaveBeenCalledWith();
    expect(commander.proposals).toHaveBeenCalledWith();
    expect(bindCommander(commander)).toBe(commander);
    await bindCommander(commander, 'p1').saveTodo({ id: 't' });
    expect(commander.saveTodo).toHaveBeenCalledWith({ id: 't' }, 'p1');
  });
});
