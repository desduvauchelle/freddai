import { useEffect, useState } from "react";
import { Button } from "@freddai/ui/components/button";
import { updateBanner, type AppUpdateState, type UpdateAction } from "./app-update";

type Update = { state: AppUpdateState; notice?: string | null; check?: () => Promise<void> | void; run?: (kind: UpdateAction) => Promise<unknown> | void };

/** Settings > Updates: the installed version, a manual check, and the updater's current status. */
export function UpdateSettings({ native, update }: { native: boolean; update: Update }) {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!native) return;
    let live = true;
    import("@tauri-apps/api/app").then(m => m.getVersion()).then(v => { if (live && typeof v === "string") setVersion(v); }).catch(e => console.error("getVersion failed", e));
    return () => { live = false; };
  }, [native]);
  const { state } = update;
  const busy = state.state === "checking" || state.state === "downloading";
  const banner = updateBanner(state);
  const status = state.state === "checking" ? "Checking for updates…" : banner?.text ?? update.notice ?? (state.state === "local_build" ? `Local build. Published version is ${state.published}.` : null);
  return <section aria-labelledby="settings-updates-heading" className="space-y-3">
    <h2 id="settings-updates-heading">Freddai updates</h2>
    <p>Current version: <strong>{version ?? (native ? "unknown" : "not available in the browser")}</strong></p>
    <div className="flex items-center gap-3">
      <Button type="button" disabled={!native || busy} onClick={() => void update.check?.()}>Check for updates</Button>
      {banner?.action && !banner.busy && <Button type="button" variant="outline" onClick={() => void update.run?.(banner.action!.kind)}>{banner.action.label}</Button>}
    </div>
    {status && <p role={banner?.error ? "alert" : "status"} className="capture-help">{status}</p>}
  </section>;
}
