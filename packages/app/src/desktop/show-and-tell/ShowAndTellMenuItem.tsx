import { useEffect, useState } from "react";
import { DropdownMenuItem, DropdownMenuShortcut } from "@freddai/ui/components/dropdown-menu";
import { DEFAULT_SHORTCUT, showAndTell, prettyShortcut, useShowAndTell, type ShowAndTellStore } from "./showAndTell";

/** "More actions" menu entries: "Show and tell: zone" and "Show and tell: app" (one "Stop show and tell" while recording).
 * The menu content mounts when opened, so the shortcut is read fresh each time; it shows on the mode the hotkey reuses. */
export function ShowAndTellMenuItem({ disabled, store = showAndTell }: { disabled?: boolean; store?: ShowAndTellStore }) {
  const [shortcut, setShortcut] = useState<string | null>(null);
  const recording = useShowAndTell(store).walk?.phase === "recording";
  useEffect(() => {
    let live = true;
    store.settings.get().then(s => { if (live) setShortcut(s?.enabled ? s.shortcut : ""); }).catch(() => { if (live) setShortcut(DEFAULT_SHORTCUT); });
    return () => { live = false; };
  }, [store]);
  const keys = !!shortcut && <DropdownMenuShortcut>{prettyShortcut(shortcut)}</DropdownMenuShortcut>;
  if (recording) return <DropdownMenuItem disabled={disabled} onSelect={() => void store.stop()}>Stop show and tell{keys}</DropdownMenuItem>;
  const last = store.getLastMode();
  return <>
    <DropdownMenuItem disabled={disabled} onSelect={() => void store.start(undefined, "zone")}>Show and tell: zone{last === "zone" && keys}</DropdownMenuItem>
    <DropdownMenuItem disabled={disabled} onSelect={() => void store.start(undefined, "app")}>Show and tell: app{last === "app" && keys}</DropdownMenuItem>
  </>;
}
