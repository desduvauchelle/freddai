// Build-time flags Vite inlines for the simulator fixture build (see apps/native/src/mobile.tsx).
interface ImportMeta {
  /** Vite's static glob import (used by fixture-pdfs.ts). */
  glob<T = unknown>(pattern: string, options: { query?: string; import?: string; eager: true }): Record<string, T>;
  readonly env: { readonly VITE_COMPANION_FIXTURE?: string; readonly VITE_COMPANION_FIXTURE_SCENARIO?: string };
}
