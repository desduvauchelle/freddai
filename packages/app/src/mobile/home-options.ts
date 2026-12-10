/** Per-device "View options" for the mobile dashboard (the desktop equivalent lives in HomeViewMenu). */
export const THREADS_PER_PROJECT_KEY = 'freddai.mobile.home.threadsPerProject';
export const SHOW_HIDDEN_KEY = 'freddai.mobile.home.showHidden';
export const THREADS_PER_PROJECT_DEFAULT = 3;
export const THREADS_PER_PROJECT_MAX = 10;

export type HomeViewOptions = { threadsPerProject: number; showHidden: boolean };
export const defaultViewOptions: HomeViewOptions = { threadsPerProject: THREADS_PER_PROJECT_DEFAULT, showHidden: false };

/** Valid values are integers 0..10; anything else falls back to the default. */
export function clampThreadsPerProject(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= THREADS_PER_PROJECT_MAX ? value : THREADS_PER_PROJECT_DEFAULT;
}
export function readThreadsPerProject(): number {
  try { const raw = localStorage.getItem(THREADS_PER_PROJECT_KEY); return raw == null ? THREADS_PER_PROJECT_DEFAULT : clampThreadsPerProject(JSON.parse(raw)); } catch { return THREADS_PER_PROJECT_DEFAULT; }
}
export function writeThreadsPerProject(value: number) {
  try { localStorage.setItem(THREADS_PER_PROJECT_KEY, JSON.stringify(clampThreadsPerProject(value))); } catch { /* storage unavailable: preference stays in memory */ }
}
export function readShowHidden(): boolean {
  try { return JSON.parse(localStorage.getItem(SHOW_HIDDEN_KEY) ?? 'false') === true; } catch { return false; }
}
export function writeShowHidden(value: boolean) {
  try { localStorage.setItem(SHOW_HIDDEN_KEY, JSON.stringify(value)); } catch { /* storage unavailable: preference stays in memory */ }
}
