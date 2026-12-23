import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommanderClient, CompanionClient } from '../companion';
import { disconnectedClient } from '../companion';
import { bindCommander, useCommanderData, type CommanderSeed } from './useCommanderData';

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

describe('useCommanderData visibility', () => {
  const setVisibility = (state: 'visible' | 'hidden') => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state }); document.dispatchEvent(new Event('visibilitychange')); };
  afterEach(() => setVisibility('visible'));
  it('refreshes immediately when the app becomes visible, without waiting for the poll', async () => {
    const commander = fake();
    const { result } = renderHook(() => useCommanderData(clientOf(commander), true, { intervalMs: 3_600_000 }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    const before = (commander.proposals as ReturnType<typeof vi.fn>).mock.calls.length;
    setVisibility('hidden');
    expect(commander.proposals).toHaveBeenCalledTimes(before);
    setVisibility('visible');
    await waitFor(() => expect(commander.proposals).toHaveBeenCalledTimes(before + 1));
  });
  it('does nothing on visibilitychange when disabled, and stops listening after unmount', async () => {
    const commander = fake();
    const off = renderHook(() => useCommanderData(clientOf(commander), false));
    setVisibility('visible');
    await act(async () => {});
    expect(commander.proposals).not.toHaveBeenCalled();
    off.unmount();
    const on = renderHook(() => useCommanderData(clientOf(commander), true, { intervalMs: 3_600_000 }));
    await waitFor(() => expect(commander.proposals).toHaveBeenCalledTimes(1));
    on.unmount();
    setVisibility('visible');
    await act(async () => {});
    expect(commander.proposals).toHaveBeenCalledTimes(1);
  });
});

describe('useCommanderData seed and scope changes (content must not appear then disappear)', () => {
  const chiefState = { ...state, manages: undefined, thread_id: 'chief-thread' } as never;
  const seed: CommanderSeed = { state: chiefState, proposals: [{ id: 'pr1' }] as never, todos: [{ id: 'td1' }] as never, notes: [{ name: 'n1' }] as never };
  const never_ = () => new Promise<never>(() => {});
  const pending = () => fake({ state: vi.fn(never_) as never, proposals: vi.fn(never_), todos: vi.fn(never_), notes: vi.fn(never_) });
  it('mounting with a seed exposes it on the first settled render, before any poll answers', async () => {
    const { result } = renderHook(() => useCommanderData(clientOf(pending()), true, { lists: true, seed }));
    await act(async () => {});
    expect(result.current.state).toBe(seed.state);
    expect(result.current.proposals).toBe(seed.proposals);
    expect(result.current.todos).toBe(seed.todos);
    expect(result.current.notes).toBe(seed.notes);
    expect(result.current.exists).toBe(true);
    expect(result.current.loaded).toBe(false);
  });
  it('a real scope change clears the other scope, and coming back to the chief shows the seed at once', async () => {
    const client = clientOf(pending());
    const { result, rerender } = renderHook(({ scope }) => useCommanderData(client, true, { lists: true, seed, scope }), { initialProps: { scope: { kind: 'commander' } as import('../../desktop/commander/scope').ChiefScope } });
    await act(async () => {});
    expect(result.current.state).toBe(seed.state);
    rerender({ scope: managerScope });
    await act(async () => {});
    expect(result.current.state).toBeNull();
    expect(result.current.proposals).toEqual([]);
    rerender({ scope: { kind: 'commander' } });
    await act(async () => {});
    expect(result.current.state).toBe(seed.state);
    expect(result.current.proposals).toBe(seed.proposals);
    expect(result.current.todos).toBe(seed.todos);
  });
  it('a seed that arrives after mount fills in; a later seed never overwrites data the Mac answered with', async () => {
    const answered = { ...(chiefState as object), thread_id: 'from-mac' } as never;
    const commander = fake({ state: vi.fn(async () => answered) as never });
    const { result, rerender } = renderHook(({ s }) => useCommanderData(clientOf(commander), true, { seed: s }), { initialProps: { s: null as CommanderSeed | null } });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    rerender({ s: seed });
    await act(async () => {});
    expect(result.current.state).toBe(answered);
  });
  it('a failed poll keeps what is shown and still reports the error', async () => {
    let fail = false;
    const commander = fake({ state: vi.fn(async () => { if (fail) throw new Error('offline'); return chiefState; }) as never });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = renderHook(() => useCommanderData(clientOf(commander), true, { intervalMs: 3_600_000 }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    fail = true;
    await act(async () => { await result.current.refresh(); });
    expect(result.current.error).toBe('offline');
    expect(result.current.state).toEqual(chiefState);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
  it('a poll that returns identical data keeps the same object identities', async () => {
    const commander = fake({ state: vi.fn(async () => structuredClone(chiefState)) as never, proposals: vi.fn(async () => [{ id: 'pr1' }] as never), todos: vi.fn(async () => [{ id: 'td1' }] as never), notes: vi.fn(async () => [{ name: 'n1' }] as never) });
    const { result } = renderHook(() => useCommanderData(clientOf(commander), true, { lists: true, intervalMs: 3_600_000 }));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    const first = { s: result.current.state, p: result.current.proposals, t: result.current.todos, n: result.current.notes };
    await act(async () => { await result.current.refresh(); });
    expect(result.current.state).toBe(first.s);
    expect(result.current.proposals).toBe(first.p);
    expect(result.current.todos).toBe(first.t);
    expect(result.current.notes).toBe(first.n);
  });
});
