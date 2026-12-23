import { createSatelliteSpeech } from '../conversation/satelliteSpeech';
import { speechSynthesisVoice } from '../conversation/deviceVoice';
import type { SpeechOutput } from '../conversation/speechOutput';
import type { CompanionClient } from './companion';
import { nativeDeviceVoice } from './companion-call';
import { hasNativeVoiceCall } from './native-shell';
import { tracedInvoke as invoke } from './js-trace';

/** The phone/tablet's speech output: the paired Mac synthesises (`client.localSpeech`), the device plays; null when the client cannot ask the Mac. */
export function createMobileSpeech(client: CompanionClient, nativeShell = false): SpeechOutput | null {
  const localSpeech = client.localSpeech;
  if (!localSpeech) return null;
  const native = nativeShell && hasNativeVoiceCall();
  return createSatelliteSpeech({
    request: (operation, input) => localSpeech.call(client, operation, input),
    deviceVoice: native ? nativeDeviceVoice() : speechSynthesisVoice(),
    playCallAudio: native ? text => invoke<void>('plugin:native-shell|call_control', { action: 'playCallAudio', text }) : undefined,
  });
}
