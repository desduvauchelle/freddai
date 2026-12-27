import type { UsageColumns } from '../desktop/useAccountUsage';
import { isAlwaysLight } from "../desktop/themes";
import { useEffect, useState } from 'react';
import { addPluginListener } from '@tauri-apps/api/core';
import { jsTrace, tracedInvoke as invoke } from './js-trace';
import { setNativePlatform } from './native-platform';

/**
 * Bridge to the mobile `native-shell` Tauri plugin (platform navigation + native composer).
 * Everything here is inert outside the Tauri mobile build: probing resolves false and the senders no-op.
 */
const PLUGIN = 'native-shell';
let available = false;
let dashboardContent = false;
let nativeVoiceCall = false;
let imageViewer = false;
let nativePush = false;
/** True when the native shell can register for APNs push notifications (iOS). */
export const hasNativePush = () => nativePush;
export const hasNativeVoiceCall = () => nativeVoiceCall;
export function hasNativeDashboardContent(): boolean { return dashboardContent; }
/** True when the native shell has a full-screen image viewer (iOS); image taps should use `presentImage` instead of the web lightbox. */
export function hasNativeImageViewer(): boolean { return imageViewer; }
let probe: Promise<boolean> | null = null;

function inTauri(): boolean {
  // iPad WebKit can use a Macintosh user agent. The installed plugin identifies the native shell.
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** True once the mobile plugin has answered a probe. Synchronous; call `probeNativeShell` (or use the hook) first. */
export function isNativeShell(): boolean { return available; }

export function probeNativeShell(): Promise<boolean> {
  if (!inTauri()) return Promise.resolve(false);
  probe ||= (async () => {
    try {
      // The native plugin may still be waiting for Tauri's root controller to attach.
      for (let attempt = 0; attempt < 50; attempt++) {
        const result = await invoke<{ installed?: boolean; nativeDashboardContent?: boolean; nativeVoiceCall?: boolean; imageViewer?: boolean; push?: boolean; platform?: string }>(`plugin:${PLUGIN}|ping`);
        if (result?.installed) { dashboardContent = !!result.nativeDashboardContent; nativeVoiceCall = !!result.nativeVoiceCall; imageViewer = result.imageViewer === true; nativePush = result.push === true; setNativePlatform(result.platform); return (available = true); }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } catch { /* Desktop builds have no native-shell plugin. */ }
    return (available = false);
  })();
  return probe;
}

export function useNativeShell(): boolean {
  const [native, setNative] = useState(isNativeShell);
  useEffect(() => {
    let live = true;
    void probeNativeShell().then(value => { if (live) setNative(value); });
    return () => { live = false; };
  }, []);
  return native;
}

export type NativeMode = 'conversation' | 'commander' | 'new' | 'dashboard' | 'project' | 'callReview' | 'board' | 'other';
/** Dashboard Commander call state. Sent with every `set_mode` so the native header can draw the indicator. `phase` is `callPhase()` or 'idle'. */
export type NativeCallState = { listenTap?: number; micRetry?: boolean; modelLabel?: string; active: boolean; startedAt: number | null; muted: boolean; phase: string;
  /** Why a tap on the bottom call pill would be refused right now (null: a start would be attempted, or a call is live). Sent with every set_mode. */ unavailableReason?: string | null;
  /** The controls belong to the open thread and replace its composer (instead of the header indicator). */ inline?: boolean;
  label?: string; error?: string | null; speakable?: boolean; speak?: boolean; canRetry?: boolean;
  /** "Just listen": speech is captured but not sent; the preview is the one-line tail of what was captured. */ listenOnly?: boolean; listenWords?: number; listenPreview?: string; /** Send was pressed but the last speech is still landing: the control shows a disabled "Sending…". */ listenSending?: boolean;
  /** Call debug recording: `debugAvailable` shows the compact button beside the model dropdown; `debug` is whether this call is being recorded now. */ debugAvailable?: boolean; debug?: boolean;
  /** Standby Mode (phone call, on-device "Hey Freddy"): `standby` is absent when the call has no Standby Mode (the button is hidden), otherwise whether it is on; `standbyState` is the native wake-word state while on. */ standby?: boolean; standbyState?: 'waiting' | 'awake' | 'suspended'; /** Awake, but the command could not be captured safely: say it again. */ standbyRepeat?: boolean;
  /** Voice barge-in is armed for this call: speaking over a reply interrupts it (the caption says "Speaking" instead of "Tap to interrupt"). */ voiceInterrupt?: boolean;
  /** Master Chief "this one" chip (call focus), already worded by the web layer; all absent = no chip. `focusState` is thread | project | none | unavailable. */ focusLabel?: string; focusState?: string; focusLocked?: boolean;
  /** Shows the compact "+" (add attachment) button beside the model dropdown. */ attachAvailable?: boolean;
  /** Files picked during the call that go with the next turn: shown as chips with their upload state. */ attachments?: NativeCallAttachment[] };
export type NativeCallAttachment = { path: string; name: string; mime: string; bytes: number; state: 'uploading' | 'ready' | 'failed'; progress?: number; error?: string };
export const NO_NATIVE_CALL: NativeCallState = { active: false, startedAt: null, muted: false, phase: 'idle' };
/** 'conversation', 'commander' and 'new' show the native bar ('commander' is a conversation whose web header draws under a transparent bar, or under the unified Master Chief | Overview bar when full screen without `threadSheet`/`back`); 'other' (pairing, loading) shows no bar; 'callReview' presents the web view (the Commander review card) in the native page sheet. */
let modeSequence = Date.now() * 1000;
export function setMode(mode: NativeMode, options: { title?: string; placeholder?: string; threadSheet?: boolean; threadSheetDepth?: number; threadSheetKey?: string; back?: boolean; call?: NativeCallState; /** Hides the native composer (the call stage is covering the thread). */ composerHidden?: boolean; /** The persisted draft for `draftKey`; the native composer starts from it when it has no in-memory draft for that key (cold launch). */ draftText?: string; /** The draft key (thread id, or 'new') the native composer text belongs to. Native text is forwarded as `composerDraft` under this key; omit while the composer is not tied to a thread. */ draftKey?: string } = {}): Promise<void> {
  if (!available) return Promise.resolve();
  return invoke<void>(`plugin:${PLUGIN}|set_mode`, { mode, forceLight: isAlwaysLight(document.documentElement.dataset.freddaiTheme), title: options.title ?? null, placeholder: options.placeholder ?? null, threadSheet: options.threadSheet ?? false, threadSheetDepth: options.threadSheetDepth, threadSheetKey: options.threadSheetKey, back: options.back ?? false, call: { ...(options.call ?? NO_NATIVE_CALL), sequence: ++modeSequence }, composerHidden: options.composerHidden ?? false, draftKey: options.draftKey ?? null, draftText: options.draftText ?? null });
}

/** Pushes the Mac connection state to the native conversation bar's computer icon (green/red/gray). */
export function setConnection(state: 'ok' | 'down' | 'connecting', message?: string, detail?: string): Promise<void> {
  if (!available) return Promise.resolve();
  return invoke<void>(`plugin:${PLUGIN}|set_connection`, { state, message: message ?? null, detail: detail ?? null });
}

/** Header metadata for the native bar's second line and thread actions menu. All keys are always sent. */
export type NativeThreadMeta = { agent?: string | null; /** The thread's connection was removed and no replacement is chosen: the agent pill shows as a warning and stays tappable without a model. */ agentMissing?: boolean; model?: string | null; access?: string | null; controlsDisabled?: boolean; project: string; projectColor?: string; attention?: string; runState: 'running' | 'waiting' | 'failed' | ''; canClearStatus?: boolean; canPin?: boolean; pinned?: boolean; canStop: boolean; stopping?: boolean; canReview: boolean; canArchive: boolean; canDelete: boolean; canRename?: boolean; /** Private (incognito) thread: the shell hides Pin, Rename and Archive, relabels Delete as Discard and adds "Private" to the subtitle. */ isPrivate?: boolean };
export function setThreadMeta(meta: NativeThreadMeta): Promise<void> {
  if (!available) return Promise.resolve();
  return invoke<void>(`plugin:${PLUGIN}|set_thread_meta`, { meta });
}

/** A file the native composer copied into the app's tmp dir. JS only ever sees its path; Rust reads and uploads it. */
export type NativeFile = { path: string; name: string; mime: string; bytes: number };

/** Puts text (and, when `files` is given, the attachment chips) back in the native composer, e.g. after a rejected send. */
export function setComposerText(text: string, files?: NativeFile[]): Promise<void> {
  if (!available) return Promise.resolve();
  return invoke<void>(`plugin:${PLUGIN}|set_composer_text`, { text, files: files ?? null });
}

/** Shows or hides the mic button; `state` ('idle' | 'transcribing') drives its busy indicator. Omit `state` to leave it unchanged. */
export function setVoice(enabled: boolean, state?: 'idle' | 'transcribing'): Promise<void> {
  if (!available) return Promise.resolve();
  return invoke<void>(`plugin:${PLUGIN}|set_voice`, { enabled, state: state ?? null });
}

/** Light haptic tick from the web layer: "selection" (default; approvals, toggles, card expand), "light" (tap confirm), or "success" | "warning" | "error". No-op outside the native shell. Fire and forget. */
export type NativeHapticKind = 'selection' | 'light' | 'success' | 'warning' | 'error';
export function haptic(kind: NativeHapticKind = 'selection'): void {
  if (!available) return;
  void invoke<void>(`plugin:${PLUGIN}|haptic`, { kind }).catch(() => undefined);
}

/** Appends dictated text to whatever is currently typed in the native composer (single-space separated). With `submit`, the native composer then sends it like the Send button (typed text + transcript + attachments). */
export function appendComposerText(text: string, submit = false): Promise<void> {
  if (!available) return Promise.resolve();
  return invoke<void>(`plugin:${PLUGIN}|append_composer_text`, { text, submit });
}

export type WebOverlayOptions = { /** Host the page in a real iOS sheet (swipe down closes it) instead of a full-screen layer. */ sheet: true; /** The swipe may not close the sheet; it is reported as `swipe-attempt`. */ locked: boolean };
/**
 * Lifts the webview above all native chrome (true) or returns it to the shell (false). Resolves once native has reparented. No-ops without the native shell.
 * With `sheet`, the first call presents the sheet with the page still hidden and a repeated call reveals it / updates `locked`; the first `false` slides the
 * sheet away and leaves a picture of the previous screen up, the second `false` removes that picture.
 */
export function setWebOverlay(open: boolean, options?: WebOverlayOptions): Promise<void> {
  if (!available) return Promise.resolve();
  return invoke<void>(`plugin:${PLUGIN}|set_web_overlay`, { open, sheet: options?.sheet ?? false, locked: options?.locked ?? false });
}

/** Fires when native closes the web overlay on its own (not in response to `setWebOverlay(false)`), e.g. thread expand/collapse. For a sheet, `swipe`: the user swiped it away; `swipe-attempt`: they tried while it was locked (still open). */
export const onWebOverlayClosed = (handler: (reason: string) => void) => listen<{ reason?: unknown }>('webOverlayClosed', payload => handler(typeof payload?.reason === 'string' ? payload.reason : 'unknown'));

/** Deletes tmp copies of attachments once their message was sent. Only files in the native attachment folder are removed. */
export function discardFiles(paths: string[]): Promise<void> {
  if (!available || !paths.length) return Promise.resolve();
  return invoke<void>(`plugin:${PLUGIN}|discard_files`, { paths });
}

export type PickerOption = { id: string; label: string; detail?: string; disabled?: boolean; /** Provider usage limit reached: shown faded but still selectable. */ exhausted?: boolean; color?: string; group?: string; };
/** Presents a native selection dialog. Resolves to the chosen option id, or null when dismissed. */
export async function pickOption(input: { title: string; options: PickerOption[]; selected?: string }): Promise<string | null> {
  if (!available) return null;
  const result = await invoke<{ picked?: boolean; id?: string }>(`plugin:${PLUGIN}|pick_option`, { title: input.title, options: input.options, selected: input.selected ?? null });
  return result?.picked && typeof result.id === 'string' ? result.id : null;
}

async function listen<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  if (!available) return () => {};
  const listener = await addPluginListener<T>(PLUGIN, event, handler);
  return () => { void listener.unregister(); };
}

export type ImageViewerAction = { id: string; label: string };
/** Opens the full-screen native image viewer. Resolves only when the user dismisses it; rejects if one is already open. `src` is a data: or http(s) URL. */
export async function presentImage(input: { src: string; title: string; caption?: string | null; actions?: ImageViewerAction[] }): Promise<void> {
  await invoke(`plugin:${PLUGIN}|present_image`, { src: input.src, title: input.title, caption: input.caption ?? null, actions: input.actions ?? [] });
}
/**
 * Opens the full-screen native PDF viewer (PDFKit, iOS/iPadOS). Resolves when the user closes it; rejects if one is already open.
 * Check `hasNativeImageViewer()` first: the same iOS native shell provides both viewers.
 */
export async function presentPdf(args: { name: string; dataBase64: string }): Promise<void> {
  await invoke(`plugin:${PLUGIN}|present_pdf`, { name: args.name, dataBase64: args.dataBase64 });
}
/** Shows a status line inside the open native image viewer. */
export async function imageViewerStatus(message: string, error = false): Promise<void> {
  await invoke(`plugin:${PLUGIN}|image_viewer_status`, { message, error });
}
/** Fires when the user taps one of the action buttons of the native image viewer (the viewer stays open). */
export const onImageViewerAction = (handler: (id: string) => void) => listen<{ id?: unknown }>('imageViewerAction', payload => {
  if (typeof payload?.id === 'string' && payload.id) handler(payload.id);
});
/** Subscribes to native composer sends (text plus attachment file paths). Resolves to an unsubscribe function. */
export const onComposerSend = (handler: (text: string, files: NativeFile[], steer: boolean) => void) => listen<{ text: string; files?: NativeFile[]; steer?: boolean }>('composerSend', payload => handler(payload.text, Array.isArray(payload.files) ? payload.files : [], !!payload.steer));
/** Subscribes to finished dictation recordings (a tmp file path and its length).
 *  `send` is true only when the release was an explicit send (armed up-arrow cue, tapping Send in tap mode, VoiceOver "Send recording"); undefined means an older native bundle that never reports intent.
 *  `id` is the native recording id: the same id must never produce two sends. */
export type RecordedDraft = { text: string; files: NativeFile[]; send?: boolean; id?: string };
export const onVoiceRecorded = (handler: (path: string, durationMs: number, draft?: RecordedDraft) => void) => listen<{ path: string; durationMs?: number; text?: string; files?: NativeFile[]; send?: boolean; id?: string }>('voiceRecorded', payload => {
  if (typeof payload?.path === 'string') handler(payload.path, Number(payload.durationMs) || 0,
    typeof payload.text === 'string' ? { text: payload.text, files: Array.isArray(payload.files) ? payload.files : [],
      ...(typeof payload.send === 'boolean' ? { send: payload.send } : {}), ...(typeof payload.id === 'string' && payload.id ? { id: payload.id } : {}) } : undefined);
});
/** Subscribes to native dictation errors such as denied microphone access. */
export const onVoiceError = (handler: (message: string) => void) => listen<{ message?: string }>('voiceError', payload => handler(typeof payload?.message === 'string' && payload.message ? payload.message : 'Dictation failed.'));
/** Subscribes to the native navigation bar back button. Resolves to an unsubscribe function. */
export const onNavBack = (handler: () => void) => listen<unknown>('navBack', () => handler());
/** Batches of native `[commander-diag]` / nav log lines (ring buffer flush), relayed to the Mac's native.log. */
export const onDiagBatch = (handler: (lines: string[]) => void) => listen<{ lines?: unknown }>('diagBatch', payload => {
  if (Array.isArray(payload?.lines)) {
    const lines = payload.lines.filter((l): l is string => typeof l === 'string');
    if (lines.length) jsTrace(`diagBatch.received n=${lines.length}`);
    handler(lines);
  }
});
/** Subscribes to taps on the native connection icon. Resolves to an unsubscribe function. */
export const onConnectionTap = (handler: () => void) => listen<unknown>('connectionTap', () => handler());
/** "Try again" on the native dashboard's offline state (same retry as the web connection banner). */
export const onConnectionRetry = (handler: () => void) => listen<unknown>('connectionRetry', () => handler());
/** Native composer text, attributed to the draft key (thread id or 'new') it was typed under. Debounced on the native side and flushed on switch/dismiss/background. */
export type ComposerDraftEvent = { thread: string; text: string };
export function parseComposerDraft(payload: { thread?: unknown; text?: unknown } | undefined): ComposerDraftEvent | null {
  return typeof payload?.thread === 'string' && payload.thread && typeof payload.text === 'string' ? { thread: payload.thread, text: payload.text } : null;
}
export const onComposerDraft = (handler: (draft: ComposerDraftEvent) => void) => listen<{ thread?: unknown; text?: unknown }>('composerDraft', payload => { const draft = parseComposerDraft(payload); if (draft) handler(draft); });

/** Subscribes to the native thread actions menu. */
export const onThreadAction = (handler: (payload: { action?: unknown; thread?: unknown; title?: unknown; path?: unknown; files?: unknown }) => void) => listen<{ action?: unknown; thread?: unknown; title?: unknown; path?: unknown; files?: unknown }>('threadAction', handler);

/** Native shell events (thread selection from push notifications and the Master Chief tab, new thread). Each resolves to an unsubscribe function. */
export const onSelectThread = (handler: (payload: { id?: unknown }) => void) => listen<{ id?: unknown }>('selectThread', handler);
export const onNewThread = (handler: (payload: { project?: unknown }) => void) => listen<{ project?: unknown }>('newThread', handler);

export const onDashboard = (handler: () => void) => listen<unknown>('dashboard', handler);

export type PushEnvironment = 'sandbox' | 'production';
/** Asks for notification permission and registers with APNs. The token arrives through `onPushToken`; denied permission resolves `granted: false` with no event. */
export async function registerForPush(): Promise<{ granted: boolean }> {
  if (!(await probeNativeShell()) || !nativePush) throw new Error('Push notifications are not available in this build');
  const result = await invoke<{ granted?: boolean }>(`plugin:${PLUGIN}|register_for_push`);
  return { granted: result?.granted === true };
}
export type CloudPushState = 'active' | 'permissionDenied' | 'iCloudUnavailable' | 'cloudKitNotEnabled' | 'failed';
export type CloudPushResult = { state: CloudPushState; detail?: string; subscribed?: number; created?: number; deleted?: number; probe?: string };
const CLOUD_PUSH_STATES: readonly string[] = ['active', 'permissionDenied', 'iCloudUnavailable', 'cloudKitNotEnabled', 'failed'];
/** Reconciles the CloudKit notification subscriptions for these pair ids (`[]` removes them all). Never throws for an unentitled build: that resolves `cloudKitNotEnabled`. */
export async function reconcileCloudPush(pairs: string[]): Promise<CloudPushResult> {
  if (!(await probeNativeShell()) || !nativePush) throw new Error('CloudKit notifications are not available in this build');
  const result = await invoke<Partial<CloudPushResult> | null>(`plugin:${PLUGIN}|reconcile_cloud_push`, { pairs });
  if (!result || typeof result.state !== 'string' || !CLOUD_PUSH_STATES.includes(result.state)) throw new Error(`Unexpected reconcile_cloud_push result: ${JSON.stringify(result)}`);
  return result as CloudPushResult;
}
/** Tells iOS which thread a live Master Chief call is on (`null` when it ended): the phone shows no foreground banner or sound for that thread's pushes meanwhile. Inert off iOS push builds. */
export async function setCallPresence(threadId: string | null): Promise<void> {
  if (!available || !nativePush) return;
  await invoke<void>(`plugin:${PLUGIN}|set_call_presence`, { threadId });
}
/** Returns and clears the thread of a notification tapped before the WebView attached its listeners. */
export async function consumePendingNotification(): Promise<string | null> {
  if (!available || !nativePush) return null;
  const result = await invoke<{ thread?: unknown }>(`plugin:${PLUGIN}|consume_pending_notification`);
  return typeof result?.thread === 'string' && result.thread ? result.thread : null;
}
/** APNs device token (lowercase hex) and the environment the build was signed for. */
export const onPushToken = (handler: (token: string, environment: PushEnvironment) => void) => listen<{ token?: unknown; environment?: unknown }>('pushToken', payload => {
  if (typeof payload?.token === 'string' && payload.token) handler(payload.token, payload.environment === 'production' ? 'production' : 'sandbox');
});
/** APNs registration failures (e.g. no network, missing entitlement). */
export const onPushTokenError = (handler: (message: string) => void) => listen<{ message?: unknown }>('pushTokenError', payload => handler(typeof payload?.message === 'string' && payload.message ? payload.message : 'Push registration failed.'));

/** What the native dashboard last accepted (serialized), and the one send in flight. */
const dashboardSend: { sent: string | null; inFlight: Promise<void> | null; queued: { model: import('./native-dashboard').NativeDashboardModel; json: string } | null } = { sent: null, inFlight: null, queued: null };
/** Forget what the native side holds (tests, or after the native view was rebuilt): the next model is sent even when identical. */
export function resetDashboardSend(): void { dashboardSend.sent = null; dashboardSend.inFlight = null; dashboardSend.queued = null; }
/**
 * Sends the dashboard model to the native shell. A model identical to the last one the shell accepted is not sent again, and while a send is in flight only the newest
 * model behind it is kept (latest wins), so a burst of renders is one IPC payload instead of several. A failed send is not remembered: the same model is sent again next time and the error rejects to the caller.
 */
export function setDashboard(model: import('./native-dashboard').NativeDashboardModel): Promise<void> {
  if (!available) return Promise.resolve();
  const json = JSON.stringify(model);
  if (dashboardSend.inFlight) {
    if (dashboardSend.queued?.json === json || (!dashboardSend.queued && dashboardSend.sent === json)) return dashboardSend.inFlight;
    dashboardSend.queued = { model, json };
    return dashboardSend.inFlight;
  }
  if (dashboardSend.sent === json) return Promise.resolve();
  const drain = async (first: { model: import('./native-dashboard').NativeDashboardModel; json: string }): Promise<void> => {
    type Send = { model: import('./native-dashboard').NativeDashboardModel; json: string };
    let current: Send | null = first;
    while (current) {
      const m: Send['model'] = current.model, j: string = current.json;
      dashboardSend.queued = null;
      try { await invoke<void>(`plugin:${PLUGIN}|set_dashboard`, { model: m }); dashboardSend.sent = j; }
      catch (e) { dashboardSend.sent = null; dashboardSend.queued = null; throw e; }
      const queued = dashboardSend.queued as Send | null;
      current = queued && queued.json !== j ? queued : null;
    }
  };
  const run = drain({ model, json }).finally(() => { if (dashboardSend.inFlight === run) dashboardSend.inFlight = null; });
  dashboardSend.inFlight = run;
  return run;
}
/** Writes the Boards widget snapshot (JSON string) into the App Group container; `changed` is whether board content differs from what the widget had. Rejects loudly (App Group missing, invalid JSON); callers log the named event. */
export async function setWidgetBoards(json: string): Promise<{ changed: boolean }> {
  if (!available) return { changed: false };
  try { return { changed: (await invoke<{ changed?: boolean }>(`plugin:${PLUGIN}|set_widget_boards`, { json }))?.changed === true }; } catch (e) { throw toError(e, 'Could not write the widget boards snapshot'); }
}
/** Removes the Boards widget snapshot (re-pair, sign-out, boards unavailable). */
export async function clearWidgetBoards(): Promise<void> {
  if (!available) return;
  try { await invoke<unknown>(`plugin:${PLUGIN}|clear_widget_boards`); } catch (e) { throw toError(e, 'Could not clear the widget boards snapshot'); }
}
export const onDashboardAction = (handler: (payload: import('./native-dashboard').DashboardAction) => void) => listen<import('./native-dashboard').DashboardAction>('dashboardAction', handler);

/** A compressed show-and-tell video in the app cache dir. JS only sees its path; Rust reads and uploads it. */
export type ShowAndTellVideo = { path: string; name: string; mime: string; bytes: number; durationS: number; warning?: string };
export type ShowAndTellRecordingState = { state: 'idle' | 'recording' | 'processing' | 'review'; elapsedS: number };

function toError(error: unknown, fallback: string): Error {
  if (error instanceof Error) return error;
  const message = typeof error === 'string' ? error : (error as { message?: unknown } | null)?.message;
  return new Error(typeof message === 'string' && message ? message : fallback);
}
async function showAndTellInvoke<T>(command: string, args: Record<string, unknown> | undefined, fallback: string): Promise<T> {
  if (!(await probeNativeShell())) throw new Error("Screen recording isn't available on this device");
  try { return await invoke<T>(`plugin:${PLUGIN}|${command}`, args); } catch (error) { throw toError(error, fallback); }
}
function toShowAndTellVideo(value: unknown): ShowAndTellVideo {
  const v = value as Partial<ShowAndTellVideo> | null;
  if (!v || typeof v.path !== 'string' || !v.path) throw new Error('The recording could not be saved');
  return { path: v.path, ...(v.warning ? { warning: v.warning } : {}), name: typeof v.name === 'string' ? v.name : 'show-and-tell.mp4', mime: typeof v.mime === 'string' ? v.mime : 'video/mp4', bytes: Number(v.bytes) || 0, durationS: Number(v.durationS) || 0 };
}

/** False off-device (non-iOS) or when ReplayKit reports screen recording as unavailable. */
export async function showAndTellRecordingAvailable(): Promise<boolean> {
  if (!(await probeNativeShell())) return false;
  try { return (await invoke<{ available?: boolean }>(`plugin:${PLUGIN}|show_and_tell_recording_available`))?.available === true; } catch (e) { throw toError(e, 'Cannot check screen recording availability'); }
}
/** Starts recording the Freddai companion itself (iOS only captures this app). */
export async function startShowAndTellRecording(opts: { microphone: boolean }): Promise<void> {
  await showAndTellInvoke<void>('start_show_and_tell_recording', { microphone: opts.microphone }, 'Could not start screen recording');
}
/** Stops recording and resolves once the video has been compressed. */
export async function stopShowAndTellRecording(): Promise<ShowAndTellVideo> {
  return toShowAndTellVideo(await showAndTellInvoke<unknown>('stop_show_and_tell_recording', undefined, 'Could not finish screen recording'));
}
export async function previewShowAndTellRecording(preview: string): Promise<void> {
  await showAndTellInvoke<void>('stop_show_and_tell_recording', { preview }, 'Could not preview recording');
}
export async function cancelShowAndTellRecording(): Promise<void> {
  if (!(await probeNativeShell())) return;
  await showAndTellInvoke<void>('cancel_show_and_tell_recording', undefined, 'Could not cancel screen recording');
}
/** Opens the Photos video picker. Resolves to null when the user cancels. */
export async function pickShowAndTellVideo(): Promise<ShowAndTellVideo | null> {
  const result = await showAndTellInvoke<{ picked?: boolean; video?: unknown }>('pick_show_and_tell_video', undefined, 'Could not read that video');
  return result?.picked && result.video ? toShowAndTellVideo(result.video) : null;
}
/** Subscribes to recording state ticks. Returns an unsubscribe function immediately (safe to call before the listener is registered). */
export function onShowAndTellRecordingState(cb: (s: ShowAndTellRecordingState) => void, onError?: (error: unknown) => void): () => void {
  let off: (() => void) | null = null;
  let cancelled = false;
  void probeNativeShell().then(() => cancelled ? () => {} : listen<{ state?: unknown; elapsedS?: unknown }>('show-and-tell-recording-state', payload => {
    const state = payload?.state === 'review' || payload?.state === 'recording' || payload?.state === 'processing' ? payload.state : 'idle';
    cb({ state, elapsedS: Number(payload?.elapsedS) || 0 });
  })).then(unlisten => { if (cancelled) unlisten(); else off = unlisten; }, error => {
    console.error('showandtell.listener_failed', error);
    if (!cancelled) onError?.(error);
  });
  return () => { cancelled = true; off?.(); off = null; };
}
