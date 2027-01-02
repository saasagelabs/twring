import { createContext, useContext } from 'react';

import type { AgentKey } from './agent-choice';
import { StepHeader, type SubStep } from '../components/StepHeader';
import { REDESIGN } from '../config/redesign';
import { FIRST_RUN_TOTAL } from '../onboarding/first-run';

/**
 * The screens after "Which agent do you use?": `line` is the one line for the picked agent (or the
 * long message, when it has no line), `computer` the long message, `another` "Where does it run?".
 */
export type ConnectWhere =
  'line' | 'another' | 'computer' | 'computer-scan' | 'computer-code' | 'online' | 'ai-app';

/** The first screen for a picked agent. */
export function firstStep(agent: AgentKey): ConnectWhere {
  switch (agent) {
    case 'claude-code':
    case 'codex':
    case 'hermes':
      return 'line';
    case 'ai-app':
      return 'ai-app';
    case 'other':
      return 'another';
  }
}

/** One screen further in; a double tap never opens it twice. */
export function stepInto(path: readonly ConnectWhere[], next: ConnectWhere): ConnectWhere[] {
  return path.at(-1) === next ? [...path] : [...path, next];
}

/** Back: the screen the person came from; an empty path is the picker. */
export function stepBack(path: readonly ConnectWhere[]): ConnectWhere[] {
  return path.slice(0, -1);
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

/** The progress line at the top of a connect screen (switch on). */
export function ConnectStepHeader({ sub }: { sub?: SubStep }) {
  const flow = useConnectFlow();
  if (!REDESIGN) return null;
  if (flow.firstRun) return <StepHeader step={2} total={FIRST_RUN_TOTAL} {...(sub && { sub })} />;
  return sub === undefined ? null : <StepHeader step={sub.step} total={sub.total} />;
}
