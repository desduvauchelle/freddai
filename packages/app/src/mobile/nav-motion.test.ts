import { describe, expect, it } from 'vitest';
import { navDirection } from './nav-motion';

const base = { nativeShell: false, sheet: false, fromSheet: false };
describe('navDirection', () => {
  it('keeps the web rise for dashboard <-> conversation in the browser', () => {
    expect(navDirection({ ...base, from: 'dashboard', to: 'conversation' })).toBe('forward');
    expect(navDirection({ ...base, from: 'conversation', to: 'dashboard' })).toBe('back');
  });
  it('skips it inside the native shell where the native crossfade owns the switch', () => {
    expect(navDirection({ ...base, nativeShell: true, from: 'dashboard', to: 'conversation' })).toBe('none');
    expect(navDirection({ ...base, nativeShell: true, from: 'conversation', to: 'dashboard' })).toBe('none');
  });
  it('still animates other native screen changes', () => {
    expect(navDirection({ ...base, nativeShell: true, from: 'dashboard', to: 'project' })).toBe('forward');
    expect(navDirection({ ...base, nativeShell: true, from: 'conversation', to: 'new' })).toBe('forward');
  });
  it('never animates sheet changes', () => {
    expect(navDirection({ ...base, sheet: true, from: 'dashboard', to: 'conversation' })).toBe('none');
    expect(navDirection({ ...base, fromSheet: true, from: 'conversation', to: 'dashboard' })).toBe('none');
  });
});
