import { SatelliteApp } from "./SatelliteApp";
import { RoleOnboarding } from "./RoleOnboarding";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { DesktopApp } from "@freddai/app/desktop";
import { HostSpeechRoot } from "@freddai/app/speech-roots";
import { RecordingPill } from "@freddai/app/show-and-tell-pill";
import { BoardWindow } from "@freddai/app/board-window";
import { MobileApp } from "@freddai/app/mobile";
import { nativeCompanionClient } from "@freddai/app/mobile-client";
import "@freddai/ui/styles.css";

function LocalEntry({ onboarding }: { onboarding: boolean }) {
  const [choosing, setChoosing] = useState(onboarding);
  return choosing ? <RoleOnboarding onLocal={() => setChoosing(false)} /> : <HostSpeechRoot><DesktopApp /></HostSpeechRoot>;
}

// Native platform owns routing; window size never unmounts active desktop work.
async function boot() {
  // The show and tell recording pill is its own always-on-top window that loads this same page.
  if (new URLSearchParams(window.location.search).get("show-and-tell-pill") === "1") {
    createRoot(document.getElementById("root")!).render(<RecordingPill />);
    return;
  }
  // A standalone board window loads this same page with `?board=<id>` and shows only that board.
  const boardWindow = new URLSearchParams(window.location.search).get("board");
  if (boardWindow && isTauri()) {
    createRoot(document.getElementById("root")!).render(<StrictMode><BoardWindow boardId={boardWindow} /></StrictMode>);
    return;
  }
  const platform = isTauri() ? await invoke<string>("platform") : "browser";
  const satellite = isTauri() && await invoke<boolean>("satellite_mode").catch(() => false);
  const onboarding = platform === "macos" && !satellite && await invoke<boolean>("satellite_onboarding_needed");
  const preview = new URLSearchParams(window.location.search).get("companion") === "1";
  createRoot(document.getElementById("root")!).render(<StrictMode>{satellite ? <SatelliteApp /> : (platform === "ios" || platform === "android")
    ? <MobileApp client={nativeCompanionClient} />
    : preview ? <MobileApp /> : <LocalEntry onboarding={onboarding} />}</StrictMode>);
}
void boot().catch(error => {
  const root = document.getElementById("root");
  if (root) root.textContent = `Freddai could not start: ${String(error)}`;
});
