import { useMemo, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { SpeechOutputProvider } from "../conversation/speechOutput";
import { createSatelliteSpeech, type LocalSpeechRequest } from "../conversation/satelliteSpeech";
import { sayVoice } from "../conversation/deviceVoice";
import { createHostSpeech } from "./localVoice";

/** Host Mac: the local voice helper plays on this Mac's speakers (no fallback voice). One output per app. */
let hostOutput: ReturnType<typeof createHostSpeech> | null = null;
export function HostSpeechRoot({ children }: { children: ReactNode }) {
  const output = useMemo(() => hostOutput ??= createHostSpeech(), []);
  return <SpeechOutputProvider value={output}>{children}</SpeechOutputProvider>;
}

/** The satellite Mac asks its host through `voice_local_remote` (same operations and errors as the phone's `local_speech`). */
export const satelliteMacRequest: LocalSpeechRequest = (operation, input) => invoke("voice_local_remote", { operation, input: input ?? {} });

/** Satellite Mac: the host synthesises, this Mac plays; macOS `say` is the device voice fallback. */
let satelliteOutput: ReturnType<typeof createSatelliteSpeech> | null = null;
export function SatelliteMacSpeechRoot({ children }: { children: ReactNode }) {
  const output = useMemo(() => satelliteOutput ??= createSatelliteSpeech({ request: satelliteMacRequest, deviceVoice: sayVoice(invoke) }), []);
  return <SpeechOutputProvider value={output}>{children}</SpeechOutputProvider>;
}
