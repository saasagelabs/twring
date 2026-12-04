import { createContext, useContext, useEffect } from 'react';
import { BackHandler } from 'react-native';

import { StepHeader, type SubStep } from '../components/StepHeader';
import { REDESIGN } from '../config/redesign';
import { FIRST_RUN_TOTAL } from '../onboarding/first-run';

export type ConnectWhere = 'computer' | 'computer-scan' | 'computer-code' | 'online' | 'ai-app';

/** One level up in Connect: the setup message, or the choice screen (undefined). */
export function parentStep(where: ConnectWhere): ConnectWhere | undefined {
  return where === 'computer-scan' || where === 'computer-code' ? 'computer' : undefined;
}

/** Leaving a connect screen: one level up inside Connect (switch on), else the usual goBack. */
export function leaveAction(hasFlowBack: boolean): 'flow-back' | 'go-back' {
  return hasFlowBack ? 'flow-back' : 'go-back';
}

export interface ConnectFlow {
  /** Opened from first run: the screens show "Step 2 of 3", Ready shows "Step 3 of 3". */
  firstRun: boolean;
  /** Back from the first screen of a sub-path (switch on): one level up instead of leaving. */
  back?: () => void;
}

export const ConnectFlowContext = createContext<ConnectFlow>({ firstRun: false });

export function useConnectFlow(): ConnectFlow {
  return useContext(ConnectFlowContext);
}

/** Android's Back runs `handler` while it is set (switch on only); true only when it handled it. */
export function useHardwareBack(handler: (() => void) | undefined): void {
  useEffect(() => {
    if (!REDESIGN || handler === undefined) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      handler();
      return true;
    });
    return () => subscription.remove();
  }, [handler]);
}

/** The progress line at the top of a connect screen (switch on). */
export function ConnectStepHeader({ sub }: { sub?: SubStep }) {
  const flow = useConnectFlow();
  if (!REDESIGN) return null;
  if (flow.firstRun) return <StepHeader step={2} total={FIRST_RUN_TOTAL} {...(sub && { sub })} />;
  return sub === undefined ? null : <StepHeader step={sub.step} total={sub.total} />;
}
