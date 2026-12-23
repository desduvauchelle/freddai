// Build-time flags Vite inlines for the simulator fixture build (see apps/native/src/mobile.tsx).
interface ImportMeta {
  /** Vite's static glob import (used by fixture-pdfs.ts). */
  glob<T = unknown>(pattern: string, options: { query?: string; import?: string; eager: true }): Record<string, T>;
  readonly env: {
    readonly VITE_COMPANION_FIXTURE?: string;
    readonly VITE_COMPANION_FIXTURE_SCENARIO?: string;
    readonly VITE_COMPANION_FIXTURE_HIDE_STATUS?: string;
    readonly VITE_COMPANION_FIXTURE_LONG_MODEL?: string;
    readonly VITE_COMPANION_FIXTURE_RESPOND_AFTER_MS?: string;
    readonly VITE_COMPANION_FIXTURE_FAIL_SEND?: string;
    readonly VITE_COMPANION_FIXTURE_SPEAK?: string;
    readonly VITE_COMPANION_FIXTURE_OFFLINE?: string;
    readonly VITE_COMPANION_FIXTURE_OFFLINE_AFTER?: string;
    readonly VITE_COMPANION_FIXTURE_TRANSCRIBE_MS?: string;
    readonly VITE_COMPANION_FIXTURE_TRANSCRIBE_FAIL?: string;
    readonly VITE_COMPANION_FIXTURE_TRANSCRIBE_EMPTY?: string;
  };
}
