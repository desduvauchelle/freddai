/** Simulator-only automation (VITE_COMPANION_FIXTURE_SCENARIO). Imported dynamically from MobileApp only when VITE_COMPANION_FIXTURE === '1'. */
export interface ScenarioActions {
  openFirstThread(): void;
  /** Opens one thread by id (missing-agent). */
  openThread?(id: string): void;
  setSettings(open: boolean): void;
  setAddProject(open: boolean): void;
  /** Replaces the native call state the shell draws (null = no call). Fixture-only: there is no real call behind it. */
  /** Dismisses / reopens the Master Chief conversation sheet the way the user would (swipe down / header indicator tap). */
  closeConversation?(): void;
  openConversation?(): void;
  setCall(state: { active: boolean; startedAt: number | null; muted: boolean; phase: string; inline?: boolean; label?: string; error?: string | null; speakable?: boolean; speak?: boolean; canRetry?: boolean; listenOnly?: boolean; listenWords?: number; listenPreview?: string } | null): void;
}

/** fake-call: a made-up call (no mic, no Mac) so the native call controls can be screenshotted. The dashboard call opens the Master Chief conversation by itself; dismissing keeps the call (header indicator); ending it leaves the conversation open. */
function fakeCall(actions: ScenarioActions): () => void {
  const startedAt = Date.now() - 65_000;
  const base = { active: true, startedAt, muted: false, speakable: true, speak: true, canRetry: false, listenOnly: false, listenWords: 0, listenPreview: '', attachAvailable: true, attachments: [], modelLabel: 'Normal' };
  const steps: [number, string, () => void][] = [
    [3000, 'dashboard call: listening (opens the conversation)', () => actions.setCall({ ...base, phase: 'listening', label: 'Listening', error: null })],
    [8000, 'call: hearing', () => actions.setCall({ ...base, phase: 'hearing', label: 'Hearing you', error: null })],
    [13000, 'call: speaking', () => actions.setCall({ ...base, phase: 'speaking', label: 'Speaking', error: null })],
    [18000, 'call: just listen', () => actions.setCall({ ...base, phase: 'justListening', label: 'Just listening', error: null, listenOnly: true, listenWords: 14, listenPreview: 'check the quarterly numbers for the board deck' })],
    [23000, 'call: error', () => actions.setCall({ ...base, phase: 'error', label: 'Error', error: 'Voice engine failed: microphone permission was revoked.', canRetry: true })],
    [28000, 'call: listening again', () => actions.setCall({ ...base, phase: 'listening', label: 'Listening', error: null })],
    [30500, 'call: muted', () => actions.setCall({ ...base, muted: true, phase: 'listening', label: 'Muted', error: null })],
    [39000, 'dismiss the conversation (call keeps going)', () => actions.closeConversation?.()],
    [48000, 'reopen the conversation from the header indicator', () => actions.openConversation?.()],
    [55000, 'end the call (conversation stays, composer returns)', () => actions.setCall(null)],
  ];
  const timers = steps.map(([ms, label, run]) => setTimeout(() => { console.info(`[fixture-scenario] step ${label}`); run(); }, ms));
  return () => timers.forEach(clearTimeout);
}

/** nested-sheets: thread at 3s, Settings at 7s, Add project over it at 11s, close Add project 15s, close Settings 19s. Returns a cancel fn. */
export function runScenario(name: string, actions: ScenarioActions): () => void {
  if (name === 'control-probe') { const t = setTimeout(actions.openFirstThread, 2000); return () => clearTimeout(t); }
  if (name === 'fake-call') return fakeCall(actions);
  // missing-agent: opens the thread whose connection was removed, so the "Choose connection" pill and notice can be exercised by hand.
  if (name === 'missing-agent') { const timer = setTimeout(() => { console.info('[fixture-scenario] step open thread with a removed connection'); actions.openThread?.('gone1'); }, 3000); return () => clearTimeout(timer); }
  // failed-first-turn / failed-with-history: open a failed thread so the in-place retry can be exercised by hand.
  if (name === 'failed-first-turn' || name === 'failed-with-history') { const id = name === 'failed-first-turn' ? 'fail1' : 'fail2'; const timer = setTimeout(() => { console.info(`[fixture-scenario] step open failed thread ${id}`); actions.openThread?.(id); }, 3000); return () => clearTimeout(timer); }
  if (name !== 'nested-sheets') return () => {};
  const steps: [number, string, () => void][] = [
    [3000, 'open thread sheet', () => actions.openFirstThread()],
    [7000, 'open Settings sheet', () => actions.setSettings(true)],
    [11000, 'open Add project sheet over Settings', () => actions.setAddProject(true)],
    [15000, 'close Add project sheet', () => actions.setAddProject(false)],
    [19000, 'close Settings sheet', () => actions.setSettings(false)],
  ];
  const timers = steps.map(([ms, label, run]) => setTimeout(() => { console.info(`[fixture-scenario] step ${label}`); run(); }, ms));
  return () => timers.forEach(clearTimeout);
}
