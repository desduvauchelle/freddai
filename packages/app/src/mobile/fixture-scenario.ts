/** Simulator-only automation (VITE_COMPANION_FIXTURE_SCENARIO). Imported dynamically from MobileApp only when VITE_COMPANION_FIXTURE === '1'. */
export interface ScenarioActions {
  openFirstThread(): void;
  setSettings(open: boolean): void;
  setAddProject(open: boolean): void;
}

/** nested-sheets: thread at 3s, Settings at 7s, Add project over it at 11s, close Add project 15s, close Settings 19s. Returns a cancel fn. */
export function runScenario(name: string, actions: ScenarioActions): () => void {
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
