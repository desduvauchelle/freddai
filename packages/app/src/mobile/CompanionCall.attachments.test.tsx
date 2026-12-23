/**
 * The phone's call "+" button, JS side: files arrive as native thread actions (window event), upload through the client's `attachPath`, show as chips in the
 * native call state, hold a ready turn with "Attaching…" in the status caption, and report failures in the native error row.
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanionCall, CALL_ATTACHMENT_EVENT } from './CompanionCall';
import { clearListenSessions } from '../desktop/voiceCall';
import type { NativeCallState } from './native-shell';
import type { CompanionClient } from './companion';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), addPluginListener: vi.fn(async () => ({ unregister: vi.fn() })) }));
vi.mock('../desktop/Dormouse', () => ({ Dormouse: () => <span /> }));
const discardFiles = vi.hoisted(() => vi.fn());
vi.mock('./native-shell', () => ({ hasNativeVoiceCall: () => false, discardFiles, useNativeShell: () => true }));
const io = vi.hoisted(() => ({ handler: (_event: { type: string; text?: string }) => {} }));
vi.mock('./companion-call', () => ({
  companionCallIo: () => ({ start: async () => {}, stop: async () => {}, setListening: async () => {}, speak: async () => {}, stopSpeaking: async () => {}, listen: async (h: typeof io.handler) => { io.handler = h; return () => {}; } }),
}));
beforeEach(() => { clearListenSessions(); localStorage.clear(); vi.useFakeTimers(); discardFiles.mockClear(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const file = { path: '/tmp/freddai-attachments/a/photo.jpg', name: 'photo.jpg', mime: 'image/jpeg', bytes: 1000 };
const attachment = { id: 'att-1', name: 'photo.jpg', bytes: 1000, mime: 'image/jpeg', sha256: 'x' };
const thread = { id: 't1', status: 'idle', messages: [], canReply: true } as never;

async function startCall(attachPath?: CompanionClient['attachPath']) {
  const sendText = vi.fn(async (_text: string, _attachments?: unknown[]) => {});
  const client = { voice: vi.fn(async () => ({ enabled: true, ready: true })), transcribe: vi.fn(), attachPath } as unknown as CompanionClient;
  const onCallState = vi.fn<(state: NativeCallState | null) => void>();
  render(<CompanionCall client={client} thread={thread} connected sendText={sendText} onActive={() => {}} onCallState={onCallState} />);
  await act(async () => { window.dispatchEvent(new Event('freddai:start-call')); });
  const now = () => onCallState.mock.lastCall?.[0] as NativeCallState;
  const native = (detail: Record<string, unknown>) => act(async () => { window.dispatchEvent(new CustomEvent(CALL_ATTACHMENT_EVENT, { detail })); });
  const say = async (text: string) => { await act(async () => { io.handler({ type: 'segment', text }); await vi.advanceTimersByTimeAsync(1200); }); };
  return { now, native, say, sendText };
}

describe('call "+" attachments (phone)', () => {
  it('offers the + only when the client can upload by path', async () => {
    expect((await startCall(undefined)).now()).toMatchObject({ attachAvailable: false, attachments: [] });
    cleanup();
    expect((await startCall(vi.fn())).now()).toMatchObject({ attachAvailable: true, attachments: [] });
  });

  it('a picked file uploads, shows as a chip, and goes with the next turn; the tmp copy is discarded', async () => {
    const attachPath = vi.fn(async () => attachment);
    const call = await startCall(attachPath);
    await call.native({ action: 'callAttach', files: [file] });
    expect(attachPath).toHaveBeenCalledWith(file, expect.any(Function));
    expect(call.now().attachments).toEqual([expect.objectContaining({ path: file.path, state: 'ready' })]);
    expect(call.sendText).not.toHaveBeenCalled();
    await call.say('look at this');
    expect(call.sendText).toHaveBeenCalledWith(expect.stringContaining('look at this'), [attachment]);
    expect(call.now().attachments).toEqual([]);
    expect(discardFiles).toHaveBeenCalledWith([file.path]);
  });

  it('says Attaching… in the status caption while a ready turn waits for the upload', async () => {
    let finish!: () => void;
    const attachPath = vi.fn(() => new Promise<typeof attachment>(resolve => { finish = () => resolve(attachment); }));
    const call = await startCall(attachPath);
    await call.native({ action: 'callAttach', files: [file] });
    expect(call.now().attachments).toEqual([expect.objectContaining({ state: 'uploading' })]);
    await call.say('here you go');
    expect(call.sendText).not.toHaveBeenCalled();
    expect(call.now().label).toBe('Attaching…');
    await act(async () => { finish(); await vi.advanceTimersByTimeAsync(0); });
    expect(call.sendText).toHaveBeenCalledWith(expect.stringContaining('here you go'), [attachment]);
    expect(call.now().label).not.toBe('Attaching…');
  });

  it('an upload failure shows in the call error row and as a failed chip; the retry action uploads again; remove discards', async () => {
    const attachPath = vi.fn().mockRejectedValueOnce(new Error('Mac unreachable')).mockResolvedValue(attachment);
    const call = await startCall(attachPath);
    await call.native({ action: 'callAttach', files: [file] });
    expect(call.now().attachments).toEqual([expect.objectContaining({ state: 'failed' })]);
    expect(call.now().error).toMatch(/Couldn't upload photo\.jpg: Mac unreachable/);
    await call.native({ action: 'callAttachRetry', path: file.path });
    expect(call.now().attachments).toEqual([expect.objectContaining({ state: 'ready' })]);
    expect(call.now().error ?? null).toBeNull();
    await call.native({ action: 'callAttachRemove', path: file.path });
    expect(call.now().attachments).toEqual([]);
    expect(discardFiles).toHaveBeenCalledWith([file.path]);
  });
});
