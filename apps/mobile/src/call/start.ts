import type { CreateCallResponse } from '@twring/contracts';

import { voicePreview } from '@/platform/voice-preview';

import { openCallScreen } from './call-screen';
import type { CallTarget } from './controller';
import { callController } from './session';

export type { CallTarget } from './controller';

/**
 * Starts a call and opens the call screen, which reads who it is with from the call itself.
 * `answered`: the session of an answered invite, joined instead of placing a new call; the call
 * screen then replaces the incoming-call screen.
 * `open: false` (iOS, answered on the system call screen): joins without opening the call screen;
 * the caller opens it once the app is in front.
 */
export function startCall(
  target: CallTarget = {},
  answered?: CreateCallResponse,
  { open = true }: { open?: boolean } = {},
): void {
  const controller = callController();
  if (controller === undefined) return;
  // A voice sample must never play over (or fight the audio session of) a call.
  voicePreview.stop();
  void controller.start(
    target.agentId !== undefined ? { agent_id: target.agentId } : {},
    target.name,
    answered,
  );
  if (!open) return;
  openCallScreen(answered === undefined ? 'open' : 'replace');
}
