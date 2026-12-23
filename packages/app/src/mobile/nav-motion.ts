export type NavScreen = 'threads' | 'conversation' | 'new' | 'dashboard' | 'project' | 'schedules' | 'showandtell' | 'scout' | 'boards';
export type NavDir = 'none' | 'forward' | 'back';

/** Depth of a screen: dashboard/threads 0, project 1, conversation/new 2. Decides which side a body change slides in from. */
export const screenDepth = (name: string) => name === 'conversation' || name === 'new' ? 2 : name === 'project' ? 1 : name === 'dashboard' || name === 'threads' ? 0 : 1;

/**
 * Direction of the web body's rise for a screen change. Sheet changes never rise. Inside the native shell the dashboard <-> Master Chief switch
 * is a native crossfade (ShellViewController homeSwitchCover), so the web rise is skipped there to avoid animating twice; the browser keeps it.
 */
export function navDirection(o: { nativeShell: boolean; from: string; to: string; sheet: boolean; fromSheet: boolean }): NavDir {
  const homeChiefSwap = o.nativeShell && o.from !== o.to && ((o.from === 'dashboard' && o.to === 'conversation') || (o.from === 'conversation' && o.to === 'dashboard'));
  if (o.sheet || o.fromSheet || homeChiefSwap) return 'none';
  return screenDepth(o.to) < screenDepth(o.from) ? 'back' : 'forward';
}
