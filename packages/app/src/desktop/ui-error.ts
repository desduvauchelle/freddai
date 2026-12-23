import { invoke, isTauri } from "@tauri-apps/api/core";

/** Longest log line we send to the native log (Rust truncates at 16 KB; this keeps the JSON valid before that). */
const DEFAULT_MAX = 12000;

/** JSON for a log line: survives circular references, BigInt and Error objects, and is cut at `maxLen` with a visible marker. Never throws. */
export function safeStringify(value: unknown, maxLen = DEFAULT_MAX): string {
  let text: string;
  try {
    const seen = new WeakSet<object>();
    text = JSON.stringify(value, (_key, v: unknown) => {
      if (typeof v === "bigint") return `${v.toString()}n`;
      if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack };
      if (typeof v === "function") return `[function ${v.name || "anonymous"}]`;
      if (typeof v === "symbol") return v.toString();
      if (v && typeof v === "object") {
        if (seen.has(v)) return "[Circular]";
        seen.add(v);
      }
      return v;
    }) ?? String(value);
  } catch (e) {
    text = `[unserializable: ${String(e)}]`;
  }
  return text.length > maxLen ? `${text.slice(0, maxLen)}…[truncated ${text.length - maxLen} chars]` : text;
}

function describe(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) return { message: error.message, ...(error.stack ? { stack: error.stack } : {}) };
  if (typeof error === "string") return { message: error };
  const record = error as { message?: unknown; stack?: unknown } | null;
  if (record && typeof record === "object" && typeof record.message === "string") return { message: record.message, ...(typeof record.stack === "string" ? { stack: record.stack } : {}) };
  return { message: safeStringify(error, 2000) };
}

/**
 * Records a UI failure in the console and, in the desktop app, in the native log (`ui_error_log`), because the webview console is not persisted.
 * `extra` must hold ids, kinds and booleans only, never message bodies or other content. Never throws.
 */
export function reportUiError(scope: string, error: unknown, extra?: Record<string, unknown>): void {
  try {
    console.error("ev=ui.error", scope, error, extra);
    if (!isTauri()) return;
    const { componentStack, ...rest } = extra ?? {};
    const { message, stack } = describe(error);
    const payload = safeStringify({
      ev: "ui.error", scope, message, stack,
      ...(componentStack ? { componentStack } : {}),
      extra: rest, at: new Date().toISOString(),
    });
    void Promise.resolve(invoke("ui_error_log", { payload })).catch(e => {
      console.error("ev=ui.error_log_failed", scope, e);
    });
  } catch (e) {
    try { console.error("ev=ui.error_log_failed", scope, e); } catch { /* nothing left to tell */ }
  }
}

let installed = false;

/** Logs uncaught errors and unhandled promise rejections of this window. Idempotent. */
export function installGlobalUiErrorLogging(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("error", event => {
    reportUiError("window.error", event.error ?? event.message, { filename: event.filename, line: event.lineno, column: event.colno });
  });
  window.addEventListener("unhandledrejection", event => {
    const reason = event.reason as { message?: unknown } | null;
    // The thread window's own handler (DesktopApp) reports refused drags; do not double up.
    if (String(reason?.message ?? reason).includes("start_dragging")) return;
    reportUiError("window.unhandledrejection", event.reason);
  });
}

/** Test seam: forget that the global listeners were installed. */
export function resetGlobalUiErrorLoggingForTests(): void { installed = false; }
