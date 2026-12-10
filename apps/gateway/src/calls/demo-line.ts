import { FakeAgentAdapter, TEST_RING_TURN } from '@twring/agent-adapter';
import {
  DEMO_AGENT_ID,
  DEMO_CALL_MAX_S,
  GUIDE_CALL_MAX_S,
  TEST_RING_CALL_MAX_S,
} from '@twring/contracts';

import { CARTESIA_DEFAULT_VOICE_ID, DEEPGRAM_DEFAULT_VOICE_ID } from '../agents/voices';
import { GuideAgent } from '../guide/guide-agent';
import { GUIDE_KEYTERMS, type GuidePricingPhase } from '../guide/knowledge';

import type { DemoMonth } from '../billing/demo-month';

import type { DailyLimits } from './daily-limits';
import type { SavedAgentCall, SavedAgentExtras } from './registry';

export const DEMO_AGENT_NAME = 'Twring demo';
export const TEST_RING_AGENT_NAME = 'Twring test';
export const GUIDE_AGENT_NAME = 'Twring guide';

/**
 * The built-in demo line (redesign spec 5.4, owner decision D1: scripted). Every account can call
 * it without saving an agent. It runs the scripted demo agent: no model, no tools, and it says it
 * is a demo. Twring never calls an agent's tools (rule 2); this agent has none. With an Anthropic
 * key the line is the Twring guide instead (ADR-052): a real voice guide, still with no tools.
 */
export interface DemoLine {
  /** DEMO_LINE_ENABLED. Off refuses demo calls; test-ring calls still start. */
  enabled: boolean;
  /** Demo calls per account per UTC day (DEMO_CALLS_PER_DAY); test-ring calls are not counted. */
  limits: Pick<DailyLimits, 'admit' | 'refund'>;
  /**
   * Demo calls per account per UTC month (DEMO_CALLS_PER_MONTH, paid plans). Counted only when
   * billing is present (shadow or on), refused only while it is enforced. Absent = no monthly count.
   */
  month?: Pick<DemoMonth, 'admit' | 'refund'>;
  /** Store reviewer logins (PASSWORD_SIGNIN_EMAILS, ADR-051): their demo calls are not counted. */
  uncounted?: readonly string[];
  /** ANTHROPIC_API_KEY set: demo calls (never the test ring) reach the Twring guide. */
  guide?: DemoGuide;
}

export interface DemoGuide {
  /** Server-side only: never sent to the phone or logged. */
  apiKey: string;
  model: string;
  /** Cartesia is configured: the guide speaks with the Cartesia default voice. */
  cartesia: boolean;
  /** Read at each call's start, so the switch to live at BILLING_START_AT needs no restart. */
  pricingPhase?: () => GuidePricingPhase;
}

export function isTestRingCall(extras?: SavedAgentExtras): boolean {
  return extras?.openingTurn === TEST_RING_TURN;
}

export function demoLineCall(
  userId: string,
  extras?: SavedAgentExtras,
  guide?: DemoGuide,
): SavedAgentCall {
  const testRing = isTestRingCall(extras);
  if (guide !== undefined && !testRing) {
    return {
      userId,
      agentId: DEMO_AGENT_ID,
      agentName: GUIDE_AGENT_NAME,
      protocol: 'cord-rest',
      voiceId: guide.cartesia ? CARTESIA_DEFAULT_VOICE_ID : DEEPGRAM_DEFAULT_VOICE_ID,
      keyterms: [...GUIDE_KEYTERMS],
      createAgent: () =>
        Promise.resolve(
          new GuideAgent({
            apiKey: guide.apiKey,
            model: guide.model,
            maxDurationS: GUIDE_CALL_MAX_S,
            pricingPhase: guide.pricingPhase?.() ?? 'today',
          }),
        ),
      // The guide greets first, from the opening 'hello'.
      openingTurn: 'hello',
      maxDurationS: GUIDE_CALL_MAX_S,
    };
  }
  return {
    userId,
    agentId: DEMO_AGENT_ID,
    agentName: testRing ? TEST_RING_AGENT_NAME : DEMO_AGENT_NAME,
    protocol: 'cord-rest',
    voiceId: DEEPGRAM_DEFAULT_VOICE_ID,
    keyterms: [],
    createAgent: () => Promise.resolve(new FakeAgentAdapter({ publicDemo: true })),
    // The demo greets first, like a real line; the test ring says its one line.
    openingTurn: testRing ? TEST_RING_TURN : 'hello',
    maxDurationS: testRing ? TEST_RING_CALL_MAX_S : DEMO_CALL_MAX_S,
  };
}
