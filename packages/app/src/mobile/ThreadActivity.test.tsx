import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThreadActivity } from './ThreadActivity';
import type { CompanionThread } from './companion';
vi.mock('../desktop/Dormouse', () => ({ Dormouse: () => null }));
afterEach(cleanup);
import { companionActivity } from './ThreadActivity';

describe('companion activity', () => {
  it.each([
    ['starting', 2, 'Starting…'], ['running', 2, 'Working…'],
    ['waiting', 4, 'Waiting for you'], ['done', 6, 'Completed'],
    ['interrupted', 7, 'Interrupted'], ['failed', 8, 'Failed · Needs attention'],
    ['idle', 0, 'Ready'],
  ])('reflects %s in the avatar and readable status', (status, mood, label) => {
    expect(companionActivity({ status }, 'ok')).toMatchObject({ mood, label });
  });
  it('gives pending input precedence over running but preserves terminal errors', () => {
    expect(companionActivity({ status: 'running', pending: {} }, 'ok').state).toBe('waiting');
    for (const status of ['failed', 'interrupted']) expect(companionActivity({ status, pending: {} }, 'ok').state).toBe(status);
  });
  it('does not present cached running state as live while disconnected', () => {
    for (const connection of ['down', 'connecting'] as const) expect(companionActivity({ status: 'running' }, connection)).toMatchObject({ mood: 0, state: 'offline' });
  });
  it('distinguishes queue pause from an active turn, and loading from ready', () => {
    expect(companionActivity({ status: 'done', queuePaused: true }, 'ok').state).toBe('paused');
    expect(companionActivity({ status: 'running', queuePaused: true }, 'ok').state).toBe('running');
    expect(companionActivity(undefined, 'ok').state).toBe('loading');
  });
});

it('offers turn controls in the companion activity row and removes them offline', () => {
  const thread = { status: 'running' } as CompanionThread;
  const onStop = vi.fn(), onResume = vi.fn();
  const view = render(<ThreadActivity thread={thread} connection="ok" onStop={onStop} onResume={onResume} />);
  fireEvent.click(screen.getByRole('button', { name: /Stop current turn/ }));
  expect(onStop).toHaveBeenCalledOnce();
  view.rerender(<ThreadActivity thread={{ ...thread, status: 'interrupted' }} connection="ok" onStop={onStop} onResume={onResume} />);
  fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
  expect(onResume).toHaveBeenCalledOnce();
  view.rerender(<ThreadActivity thread={{ ...thread, status: 'interrupted' }} connection="down" onStop={onStop} onResume={onResume} />);
  expect(screen.queryByRole('button')).toBeNull();
});

it('passes pending stop/resume through to a disabled busy control', () => {
  const thread = { status: 'running' } as CompanionThread;
  const onStop = vi.fn(), onResume = vi.fn();
  const view = render(<ThreadActivity thread={thread} connection="ok" onStop={onStop} onResume={onResume} pending="stop" />);
  const stopping = screen.getByRole('button', { name: 'Stopping…' });
  expect(stopping.getAttribute('aria-busy')).toBe('true');
  expect((stopping as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(stopping);
  expect(onStop).not.toHaveBeenCalled();
  view.rerender(<ThreadActivity thread={{ ...thread, status: 'interrupted' }} connection="ok" onStop={onStop} onResume={onResume} pending="resume" />);
  const resuming = screen.getByRole('button', { name: /Resuming…/ });
  expect(resuming.getAttribute('aria-busy')).toBe('true');
  expect((resuming as HTMLButtonElement).disabled).toBe(true);
});

it('toggles companion pins without firing turn actions and disables pinning offline', () => {
  const thread = { status: 'running', pinned: false } as CompanionThread;
  const onTogglePin = vi.fn(), onStop = vi.fn();
  const view = render(<ThreadActivity thread={thread} connection="ok" onTogglePin={onTogglePin} onStop={onStop} />);
  fireEvent.click(screen.getByRole('button', { name: 'Pin thread' }));
  expect(onTogglePin).toHaveBeenLastCalledWith(true);
  expect(onStop).not.toHaveBeenCalled();
  view.rerender(<ThreadActivity thread={{ ...thread, pinned: true }} connection="ok" onTogglePin={onTogglePin} />);
  fireEvent.click(screen.getByRole('button', { name: 'Unpin thread' }));
  expect(onTogglePin).toHaveBeenLastCalledWith(false);
  view.rerender(<ThreadActivity thread={thread} connection="down" disabled onTogglePin={onTogglePin} />);
  fireEvent.click(screen.getByRole('button', { name: 'Pin thread' }));
  expect(onTogglePin).toHaveBeenCalledTimes(2);
});

it('keeps companion pins interactive during unrelated pending actions', () => {
  const toggle = vi.fn();
  render(<ThreadActivity thread={{ status: 'running', pinned: true } as CompanionThread} connection="ok" disabled pending="stop" onTogglePin={toggle} />);
  const pin = screen.getByRole('button', { name: 'Unpin thread' }) as HTMLButtonElement;
  expect(pin.disabled).toBe(false);
  fireEvent.click(pin);
  expect(toggle).toHaveBeenCalledWith(false);
});

describe('manager avatar in the activity row', () => {
  const thread = { id: 't', status: 'running' } as unknown as CompanionThread;
  it('shows the supplied avatar instead of the default character', () => {
    render(<ThreadActivity thread={thread} connection="ok" compact avatar={<span data-testid="chosen" />} />);
    expect(screen.getByTestId('chosen')).toBeTruthy();
  });
});

it.each(['done', 'idle'])('renders nothing at all for a %s thread (no avatar, no status text, no empty row)', status => {
  const { container } = render(<ThreadActivity thread={{ status } as CompanionThread} connection="ok" />);
  expect(container.firstChild).toBeNull();
  expect(screen.queryByText('Completed')).toBeNull();
  expect(screen.queryByText('Ready')).toBeNull();
});

it('keeps pin control and children for a done thread but drops its status text', () => {
  const { container } = render(<ThreadActivity thread={{ status: 'done', pinned: false } as CompanionThread} connection="ok" onTogglePin={() => {}}><i data-testid="extra" /></ThreadActivity>);
  expect(container.querySelector('.companion-activity')).not.toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('button', { name: 'Pin thread' })).toBeTruthy();
  expect(screen.getByTestId('extra')).toBeTruthy();
});

it.each([['running', 'Working…'], ['waiting', 'Waiting for you'], ['failed', 'Failed · Needs attention'], ['interrupted', 'Interrupted']])('still announces %s', (status, label) => {
  render(<ThreadActivity thread={{ status } as CompanionThread} connection="ok" />);
  expect(screen.getByRole('status').textContent).toBe(label);
});
