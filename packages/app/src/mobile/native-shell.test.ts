import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke, addPluginListener: vi.fn() }));

beforeEach(() => { vi.resetModules(); invoke.mockReset(); });
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function tauri() {
  Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true });
}

it('uses the native plugin on an iPad with a Macintosh user agent', async () => {
  tauri();
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15' });
  invoke.mockResolvedValue({ installed: true });
  const shell = await import('./native-shell');
  expect(await shell.probeNativeShell()).toBe(true);
  expect(shell.isNativeShell()).toBe(true);
  expect(invoke).toHaveBeenCalledWith('plugin:native-shell|ping');
});

it('waits for the native root controller and shares simultaneous probes', async () => {
  tauri();
  vi.useFakeTimers();
  invoke.mockResolvedValueOnce({ installed: false }).mockResolvedValue({ installed: true });
  const shell = await import('./native-shell');
  const first = shell.probeNativeShell();
  expect(shell.probeNativeShell()).toBe(first);
  await vi.advanceTimersByTimeAsync(100);
  expect(await first).toBe(true);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('keeps browser previews inert', async () => {
  const shell = await import('./native-shell');
  expect(await shell.probeNativeShell()).toBe(false);
  expect(invoke).not.toHaveBeenCalled();
});

it('keeps desktop Tauri builds without the plugin inert', async () => {
  tauri();
  invoke.mockRejectedValue(new Error('Plugin not found'));
  const shell = await import('./native-shell');
  expect(await shell.probeNativeShell()).toBe(false);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('drives the native mic button and appends dictated text through the plugin', async () => {
  tauri();
  invoke.mockResolvedValue({ installed: true });
  const shell = await import('./native-shell');
  await shell.probeNativeShell();
  invoke.mockClear();
  await shell.setVoice(true, 'transcribing');
  await shell.setVoice(false);
  await shell.appendComposerText('hello');
  expect(invoke).toHaveBeenNthCalledWith(1, 'plugin:native-shell|set_voice', { enabled: true, state: 'transcribing' });
  expect(invoke).toHaveBeenNthCalledWith(2, 'plugin:native-shell|set_voice', { enabled: false, state: null });
  expect(invoke).toHaveBeenNthCalledWith(3, 'plugin:native-shell|append_composer_text', { text: 'hello', submit: false });
});

async function nativeShell() {
  tauri();
  invoke.mockImplementation(async (cmd: string) => (cmd === 'plugin:native-shell|ping' ? { installed: true } : undefined));
  return import('./native-shell');
}
const video = { path: '/c/a.mp4', name: 'a.mp4', mime: 'video/mp4', bytes: 10, durationS: 3 };

it('show and tell bindings are inert outside the native shell', async () => {
  const shell = await import('./native-shell');
  expect(await shell.showAndTellRecordingAvailable()).toBe(false);
  await expect(shell.startShowAndTellRecording({ microphone: true })).rejects.toThrow("isn't available");
  await expect(shell.pickShowAndTellVideo()).rejects.toThrow("isn't available");
  await expect(shell.cancelShowAndTellRecording()).resolves.toBeUndefined();
  expect(invoke).not.toHaveBeenCalled();
});

it('invokes the show and tell commands and unwraps results', async () => {
  const shell = await nativeShell();
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd.endsWith('|ping')) return { installed: true };
    if (cmd.endsWith('|show_and_tell_recording_available')) return { available: true };
    if (cmd.endsWith('|stop_show_and_tell_recording')) return video;
    if (cmd.endsWith('|pick_show_and_tell_video')) return { picked: true, video };
  });
  expect(await shell.showAndTellRecordingAvailable()).toBe(true);
  await shell.startShowAndTellRecording({ microphone: false });
  expect(invoke).toHaveBeenCalledWith('plugin:native-shell|start_show_and_tell_recording', { microphone: false });
  expect(await shell.stopShowAndTellRecording()).toEqual(video);
  await shell.previewShowAndTellRecording(video.path);
  expect(invoke).toHaveBeenCalledWith('plugin:native-shell|stop_show_and_tell_recording', { preview: video.path });
  expect(await shell.pickShowAndTellVideo()).toEqual(video);
  await shell.cancelShowAndTellRecording();
  expect(invoke).toHaveBeenCalledWith('plugin:native-shell|cancel_show_and_tell_recording', undefined);
});

it('resolves null when the picker is cancelled and surfaces native error messages', async () => {
  const shell = await nativeShell();
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd.endsWith('|ping')) return { installed: true };
    if (cmd.endsWith('|pick_show_and_tell_video')) return { picked: false };
    throw 'Screen recording permission was denied';
  });
  expect(await shell.pickShowAndTellVideo()).toBeNull();
  await expect(shell.startShowAndTellRecording({ microphone: true })).rejects.toThrow('Screen recording permission was denied');
});

it('subscribes to recording state and unsubscribes, even before registration finishes', async () => {
  const shell = await nativeShell();
  const unregister = vi.fn();
  let handler: ((p: unknown) => void) | undefined;
  const core = await import('@tauri-apps/api/core');
  vi.mocked(core.addPluginListener).mockImplementation((async (_p: string, event: string, h: (p: unknown) => void) => {
    expect(event).toBe('show-and-tell-recording-state');
    handler = h;
    return { unregister };
  }) as never);
  const seen: unknown[] = [];
  const off = shell.onShowAndTellRecordingState(s => seen.push(s));
  await new Promise(r => setTimeout(r, 0));
  handler?.({ state: 'recording', elapsedS: 4 });
  handler?.({ state: 'review', elapsedS: 600 });
  handler?.({ state: 'bogus' });
  expect(seen).toEqual([{ state: 'recording', elapsedS: 4 }, { state: 'review', elapsedS: 600 }, { state: 'idle', elapsedS: 0 }]);
  off();
  expect(unregister).toHaveBeenCalled();
  const early = shell.onShowAndTellRecordingState(() => {});
  early();
  await new Promise(r => setTimeout(r, 0));
  // Unsubscribing before registration finishes never registers a listener at all.
  expect(core.addPluginListener).toHaveBeenCalledTimes(1);
  expect(unregister).toHaveBeenCalledTimes(1);
});

it('tracks the native image viewer capability and drives it through the plugin', async () => {
  tauri();
  invoke.mockResolvedValue({ installed: true, imageViewer: true });
  const shell = await import('./native-shell');
  expect(shell.hasNativeImageViewer()).toBe(false);
  await shell.probeNativeShell();
  expect(shell.hasNativeImageViewer()).toBe(true);
  invoke.mockClear();
  invoke.mockResolvedValue({});
  const actions = [{ id: 'copy', label: 'Copy path' }];
  await shell.presentImage({ src: 'data:image/png;base64,AAAA', title: 'Design', caption: '/tmp/a.png', actions });
  expect(invoke).toHaveBeenCalledWith('plugin:native-shell|present_image', { src: 'data:image/png;base64,AAAA', title: 'Design', caption: '/tmp/a.png', actions });
  await shell.presentImage({ src: 'https://x.test/a.png', title: 'a' });
  expect(invoke).toHaveBeenLastCalledWith('plugin:native-shell|present_image', { src: 'https://x.test/a.png', title: 'a', caption: null, actions: [] });
  await shell.imageViewerStatus('Path copied');
  expect(invoke).toHaveBeenLastCalledWith('plugin:native-shell|image_viewer_status', { message: 'Path copied', error: false });
  await shell.imageViewerStatus('Nope', true);
  expect(invoke).toHaveBeenLastCalledWith('plugin:native-shell|image_viewer_status', { message: 'Nope', error: true });
});

it('leaves the image viewer capability off when the ping omits it', async () => {
  tauri();
  invoke.mockResolvedValue({ installed: true });
  const shell = await import('./native-shell');
  await shell.probeNativeShell();
  expect(shell.hasNativeImageViewer()).toBe(false);
});

it('delivers imageViewerAction ids and ignores malformed payloads', async () => {
  tauri();
  invoke.mockResolvedValue({ installed: true });
  const core = await import('@tauri-apps/api/core');
  let emit: (payload: unknown) => void = () => {};
  vi.mocked(core.addPluginListener).mockImplementation((async (_plugin: string, event: string, cb: (p: unknown) => void) => { if (event === 'imageViewerAction') emit = cb; return { unregister: vi.fn() }; }) as never);
  const shell = await import('./native-shell');
  await shell.probeNativeShell();
  const handler = vi.fn();
  await shell.onImageViewerAction(handler);
  emit({ id: 'copy' }); emit({ id: '' }); emit({ id: 3 }); emit(null);
  expect(handler.mock.calls).toEqual([['copy']]);
});
