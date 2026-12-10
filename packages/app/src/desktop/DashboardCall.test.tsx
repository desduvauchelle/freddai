import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DashboardCall, serialDispatch } from './DashboardCall';
import { SEND_DELAY_MS, type CallEvent, type CallIo } from './voiceCall';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('dashboard Master Chief calls', () => {
  it('serializes rapid project requests and continues after a failed dispatch', async () => {
    let finish!: () => void;
    const send = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; })).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const dispatch = serialDispatch(send);
    const first = dispatch('Freddai: add a feature');
    const second = dispatch('Recursive Engine: fix this');
    const rejected = expect(second).rejects.toThrow('offline');
    const third = dispatch('HCCI: update this');
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    finish(); await first; await rejected; await third;
    expect(send.mock.calls.map(args => args[0])).toEqual(['Freddai: add a feature', 'Recursive Engine: fix this', 'HCCI: update this']);
  });

  it.each([false, true])('keeps Master Chief call routing with native header launcher %s', async hideLauncher => {
    vi.useFakeTimers();
    let emit!: (event: CallEvent) => void;
    const io: CallIo = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}), speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}), listen: vi.fn(async handler => { emit = handler; return () => {}; }) };
    const sendText = vi.fn(async (_text: string) => {});
    const props = { visible: true, enabled: true, hideLauncher, connected: true, io, sendText, view: { busy: false, messages: [] } };
    const ui = render(<DashboardCall {...props} />);
    expect(screen.queryByRole('button', { name: 'Call Master Chief' }) !== null).toBe(!hideLauncher);
    await act(async () => {
      if (hideLauncher) window.dispatchEvent(new Event('freddai:start-dashboard-call'));
      else fireEvent.click(screen.getByRole('button', { name: 'Call Master Chief' }));
    });
    expect(io.start).toHaveBeenCalledTimes(1);
    ui.rerender(<DashboardCall {...props} visible={false} />);
    expect(screen.queryByLabelText('Master Chief call') !== null).toBe(!hideLauncher);
    await act(async () => { emit({ type: 'segment', text: 'For HCCI, add search' }); await vi.advanceTimersByTimeAsync(SEND_DELAY_MS); });
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText.mock.calls[0]?.[0]).toContain('For HCCI, add search');
    await act(async () => { ui.rerender(<DashboardCall {...props} visible={false} view={{ busy: false, messages: [{ id: 'u', role: 'user', text: String(sendText.mock.calls[0]?.[0]) }, { id: 'a', role: 'assistant', text: '<spoken>I have proposed the search task for HCCI.</spoken>' }] }} />); });
    expect(io.speak).not.toHaveBeenCalled();
    expect(io.setListening).not.toHaveBeenCalled();
    await act(async () => { ui.rerender(<DashboardCall {...props} visible={false} connected={false} />); });
    expect(io.stop).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText('Master Chief call')).toBeNull();
  });

  it('reports a named reason instead of silently ignoring a refused native start', async () => {
    const onBlocked = vi.fn();
    const sendText = vi.fn(async (_text: string) => {});
    const props = { enabled: false, hideLauncher: true, connected: true, sendText, view: { busy: false, messages: [] }, unavailableReason: 'not connected to your Mac', onBlocked };
    const ui = render(<DashboardCall {...props} visible />);
    await act(async () => { window.dispatchEvent(new Event('freddai:start-dashboard-call')); });
    expect(onBlocked).toHaveBeenCalledWith('not connected to your Mac', expect.objectContaining({ visible: true, enabled: false }));
    onBlocked.mockClear();
    ui.rerender(<DashboardCall {...props} visible={false} />);
    await act(async () => { window.dispatchEvent(new Event('freddai:start-dashboard-call')); });
    expect(onBlocked).toHaveBeenCalledWith(expect.stringContaining('dashboard'), expect.anything());
  });

  it('surfaces a call start error through onBlocked', async () => {
    const onBlocked = vi.fn();
    const io: CallIo = { start: vi.fn(async () => { throw new Error('microphone permission denied'); }), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}), speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}), listen: vi.fn(async () => () => {}) };
    render(<DashboardCall visible enabled hideLauncher connected io={io} sendText={vi.fn(async () => {})} view={{ busy: false, messages: [] }} onBlocked={onBlocked} />);
    await act(async () => { window.dispatchEvent(new Event('freddai:start-dashboard-call')); });
    expect(onBlocked).toHaveBeenCalledWith(expect.stringContaining('microphone permission denied'));
  });

  function makeIo() {
    let emit!: (event: CallEvent) => void;
    const io: CallIo = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}), setListening: vi.fn(async () => {}), speak: vi.fn(async () => {}), stopSpeaking: vi.fn(async () => {}), listen: vi.fn(async handler => { emit = handler; return () => {}; }) };
    return { io, emit: (e: CallEvent) => emit(e) };
  }
  const baseView = { busy: false, messages: [] };

  it('renders the call controls only inside the thread composer slot and keeps the call running across slot changes', async () => {
    vi.useFakeTimers();
    const { io, emit } = makeIo();
    const sendText = vi.fn(async () => {});
    const onOpenCall = vi.fn();
    const slot = document.createElement('div'); document.body.appendChild(slot);
    const props = { visible: true, enabled: true, io, sendText, view: baseView, modelPicker: <span>Normal</span>, onOpenCall };
    const ui = render(<DashboardCall {...props} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Call Master Chief' })); });
    // No slot yet (the thread is not showing): the header pill stands in, and brings the thread forward.
    fireEvent.click(screen.getByRole('button', { name: 'Return to call' }));
    expect(onOpenCall).toHaveBeenCalledTimes(1);
    ui.rerender(<DashboardCall {...props} composerSlot={slot} />);
    const controls = within(within(slot).getByRole('region', { name: 'Call with Master Chief' }));
    expect(screen.queryByLabelText('Master Chief call')).toBeNull();
    fireEvent.click(controls.getByRole('button', { name: /^(Speak|Stop speaking) replies$/ }));
    fireEvent.click(controls.getByRole('button', { name: 'Pause listening' }));
    await act(async () => { emit({ type: 'segment', text: 'Keep listening while I browse' }); await vi.advanceTimersByTimeAsync(SEND_DELAY_MS); });
    expect(sendText).toHaveBeenCalledTimes(1);
    ui.rerender(<DashboardCall {...props} composerSlot={null} />);
    expect(screen.getByLabelText('Master Chief call')).toBeTruthy();
    ui.rerender(<DashboardCall {...props} composerSlot={slot} />);
    expect(within(slot).getByRole('button', { name: 'Resume listening' })).toBeTruthy();
    fireEvent.click(within(slot).getByRole('button', { name: 'End call' }));
    expect(io.stop).toHaveBeenCalledTimes(1);
    expect(io.start).toHaveBeenCalledTimes(1);
    expect(within(slot).queryByRole('region', { name: 'Call with Master Chief' })).toBeNull();
    slot.remove();
  });

  describe('compact call pill', () => {
    it('shows a timer that advances, with mute and End call buttons', async () => {
      vi.useFakeTimers();
      const { io } = makeIo();
      render(<DashboardCall visible enabled io={io} sendText={async () => {}} view={baseView} />);
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Call Master Chief' })); });
      const pill = screen.getByLabelText('Master Chief call');
      expect(pill.textContent).toContain('0:00');
      expect(screen.queryByText(/Details/)).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(65_000); });
      expect(screen.getByLabelText('Call duration').textContent).toBe('1:05');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pause listening' })); });
      expect(screen.getByRole('button', { name: 'Resume listening' })).toBeTruthy();
      expect(pill.getAttribute('data-phase')).toBe('paused');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'End call' })); });
      expect(io.stop).toHaveBeenCalled();
      expect(screen.queryByLabelText('Master Chief call')).toBeNull();
    });

    it('draws no pill with the native header but the call stays controllable by window events', async () => {
      vi.useFakeTimers();
      const { io } = makeIo();
      const states: unknown[] = [];
      render(<DashboardCall visible enabled hideLauncher io={io} sendText={async () => {}} view={baseView} onCallState={s => states.push(s)} />);
      await act(async () => { window.dispatchEvent(new Event('freddai:start-dashboard-call')); });
      expect(io.start).toHaveBeenCalledTimes(1);
      expect(screen.queryByLabelText('Master Chief call')).toBeNull();
      expect(states.at(-1)).toMatchObject({ active: true, muted: false, startedAt: expect.any(Number) });
      await act(async () => { window.dispatchEvent(new Event('freddai:toggle-dashboard-call-mute')); });
      expect(states.at(-1)).toMatchObject({ active: true, muted: true, phase: 'paused' });
      await act(async () => { window.dispatchEvent(new Event('freddai:end-dashboard-call')); });
      expect(io.stop).toHaveBeenCalled();
      expect(states.at(-1)).toEqual({ active: false, startedAt: null, muted: false, phase: 'idle' });
    });

    it('sends the full native call state and routes speak / retry / dismiss / listen window events to the dashboard call', async () => {
      vi.useFakeTimers();
      const { io } = makeIo();
      const states: Record<string, unknown>[] = [];
      render(<DashboardCall visible enabled hideLauncher io={io} sendText={async () => {}} view={baseView} syncError="Sync is behind" onCallState={s => states.push(s as never)} />);
      await act(async () => { window.dispatchEvent(new Event('freddai:start-dashboard-call')); });
      expect(states.at(-1)).toMatchObject({ active: true, label: expect.any(String), error: 'Sync is behind', speakable: expect.any(Boolean), speak: expect.any(Boolean), canRetry: false, listenOnly: false, listenWords: 0, listenPreview: '' });
      await act(async () => { window.dispatchEvent(new Event('freddai:toggle-dashboard-call-listen')); });
      expect(states.at(-1)).toMatchObject({ listenOnly: true, phase: 'justListening' });
      const before = states.at(-1)!.speak;
      await act(async () => { window.dispatchEvent(new Event('freddai:toggle-dashboard-call-speak')); });
      // Speak replies is only offered on satellites; the event must never throw and a speakable call flips it.
      if (states.at(-1)!.speakable) expect(states.at(-1)!.speak).toBe(!before);
      await act(async () => { window.dispatchEvent(new Event('freddai:retry-dashboard-call')); window.dispatchEvent(new Event('freddai:dismiss-dashboard-call-error')); });
      expect(states.at(-1)).toMatchObject({ active: true });
    });

    it('keeps errors visible, with and without the pill', async () => {
      vi.useFakeTimers();
      for (const hideLauncher of [false, true]) {
        const { io } = makeIo();
        io.start = vi.fn(async () => { throw new Error('mic denied'); });
        const ui = render(<DashboardCall visible enabled hideLauncher={hideLauncher} io={io} sendText={async () => {}} view={baseView} syncError="Sync is behind" />);
        await act(async () => { window.dispatchEvent(new Event('freddai:start-dashboard-call')); });
        const alert = screen.getByRole('alert');
        expect(alert.textContent).toContain('mic denied');
        expect(alert.textContent).toContain('Sync is behind');
        ui.unmount();
        cleanup();
      }
    });
  });

  it.each([false, true])('shows Stop speaking on the host while the voice talks, without the satellite toggles (native header %s)', async hideLauncher => {
    vi.useFakeTimers();
    const { io, emit } = makeIo();
    render(<DashboardCall visible enabled hideLauncher={hideLauncher} io={io} sendText={async () => {}} view={baseView} />);
    await act(async () => { window.dispatchEvent(new Event('freddai:start-dashboard-call')); });
    expect(screen.queryByRole('button', { name: 'Stop speaking' })).toBeNull();
    await act(async () => { emit({ type: 'tts-start' }); });
    expect(screen.queryByRole('button', { name: /^(Speak|Stop speaking) replies$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Acknowledgement sound' })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop speaking' })); });
    expect(io.stopSpeaking).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('forwards ordinary speech to Commander without wake words or spoken replies (native header %s)', async hideLauncher => {
    vi.useFakeTimers();
    const { io, emit } = makeIo();
    const sendText = vi.fn(async () => {});
    const launch = vi.fn(async () => {});
    render(<DashboardCall visible enabled hideLauncher={hideLauncher} io={io} sendText={sendText} view={{ busy: true, messages: [] }} commandCenter={{ projects: [], accounts: [], native: false, homeSelections: {}, launch }} />);
    await act(async () => { window.dispatchEvent(new Event('freddai:start-dashboard-call')); });
    for (const text of ['Please fix search', 'Freddie update the tests', 'go']) {
      await act(async () => { emit({ type: 'segment', text }); await vi.advanceTimersByTimeAsync(SEND_DELAY_MS); });
      expect(sendText).toHaveBeenLastCalledWith(text);
    }
    expect(sendText).toHaveBeenCalledTimes(3);
    expect(launch).not.toHaveBeenCalled();
    expect(io.speak).not.toHaveBeenCalled();
    expect(io.setListening).not.toHaveBeenCalled();
  });
});
