/**
 * Which native shell hosts the web layer ('ios' covers iPhone and iPad). Set once by `probeNativeShell` from the plugin's ping answer
 * and kept on <html> so UI code can branch on it without importing the (heavily mocked) native-shell module.
 * Null on desktop, the plain browser, and shells that do not report a platform (Android).
 */
export type NativePlatform = 'ios';
const ATTRIBUTE = 'data-freddai-native-platform';

export function nativePlatform(): NativePlatform | null {
  if (typeof document === 'undefined') return null;
  return document.documentElement.getAttribute(ATTRIBUTE) === 'ios' ? 'ios' : null;
}

export function setNativePlatform(platform: unknown): void {
  if (typeof document === 'undefined') return;
  if (platform === 'ios') document.documentElement.setAttribute(ATTRIBUTE, 'ios');
  else document.documentElement.removeAttribute(ATTRIBUTE);
}
