import { AudioModule } from 'expo-audio';

import type { MicrophonePermission, MicrophonePermissionService } from '@/call/transport';

type Answer = { granted: boolean; status: unknown; canAskAgain: boolean };

function fromAnswer(response: Answer): MicrophonePermission {
  if (response.granted) return 'granted';
  if (String(response.status) === 'undetermined') return 'undetermined';
  return response.canAskAgain ? 'denied' : 'blocked';
}

/**
 * iOS (and any platform without an Android-style runtime request): the system prompt appears on
 * first microphone capture, and a denial surfaces as a capture error the controller maps to
 * MIC_PERMISSION_DENIED. `prompt()` asks up front, for the readiness row only. Android overrides
 * this in microphone.android.ts.
 */
export const microphonePermission: MicrophonePermissionService = {
  request: () => Promise.resolve('undetermined'),
  async status(): Promise<MicrophonePermission> {
    try {
      return fromAnswer(await AudioModule.getRecordingPermissionsAsync());
    } catch {
      return 'undetermined';
    }
  },
  async prompt(): Promise<MicrophonePermission> {
    try {
      return fromAnswer(await AudioModule.requestRecordingPermissionsAsync());
    } catch {
      return 'undetermined';
    }
  },
};
