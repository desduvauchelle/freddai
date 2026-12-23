import { setNavTimingSink, type NavTimingEvent } from "./nav-timing";
import { jsTrace } from "../mobile/js-trace";

const MAX_LINE = 4000;
const json = (event: NavTimingEvent) => { try { return JSON.stringify(event).slice(0, MAX_LINE); } catch { return "{}"; } };

type DiagWindow = { webkit?: { messageHandlers?: { freddaiDiag?: unknown } }; __TAURI_INTERNALS__?: unknown };
let reportedFailure = false;

// One sink for every client, routed per event. The desktop bundle loads BOTH DesktopApp and MobileApp
// (apps/native/src/main.tsx), so two module-level installers used to overwrite each other and the
// desktop lines went to a diag handler that does not exist there, silently.
//  - iOS shell (has the `freddaiDiag` handler): `ev=<ev> <json>` into the on-device diag log.
//  - Tauri without that handler (Mac host, satellite Mac): `perf_probe_log`, which lands in
//    ~/Library/Logs/Freddai/native.log as `ev=perf_probe {"ev":"nav_timing",...}`.
const QUIET_MS = 250;
/** Routine polls that succeeded quickly and changed nothing stay in the ring buffer only: several fire every few seconds. */
function routine(event: NavTimingEvent): boolean {
  const e = event as unknown as { ev?: string; ok?: boolean; ms?: number; kind?: string; name?: string };
  if (e.ev !== "fetch_timing" || e.ok !== true || typeof e.ms !== "number" || e.ms >= QUIET_MS) return false;
  return e.kind === "unchanged" || (typeof e.name === "string" && e.name.startsWith("commander."));
}

function route(event: NavTimingEvent): void {
  if (typeof window === "undefined" || routine(event)) return;
  const w = window as unknown as DiagWindow;
  if (w.webkit?.messageHandlers?.freddaiDiag) { jsTrace(`ev=${event.ev} ${json(event)}`); return; }
  if (!("__TAURI_INTERNALS__" in w)) { jsTrace(`ev=${event.ev} ${json(event)}`); return; } // browser preview: console only
  void import("@tauri-apps/api/core").then(({ invoke }) => invoke("perf_probe_log", { json: json(event) })).catch(error => {
    if (reportedFailure) return;
    reportedFailure = true;
    console.error("nav_timing.log_failed", error);
  });
}

function install(): void { setNavTimingSink(route); }

/** Desktop entry point. Same routed sink as mobile, so install order between the two cannot matter. */
export function installDesktopNavTimingSink(): void { install(); }

/** Mobile/companion entry point. Same routed sink as desktop. */
export function installMobileNavTimingSink(): void { install(); }
