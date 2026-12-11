import {
  DEMO_AGENT_ID,
  DEMO_CALL_MAX_S,
  GUIDE_CALL_MAX_S,
  TEST_RING_CALL_MAX_S,
} from '@twring/contracts';
import { FakeAgentAdapter, TEST_RING_TURN } from '@twring/agent-adapter';
import { expect, it } from 'vitest';

import { CARTESIA_DEFAULT_VOICE_ID, DEEPGRAM_DEFAULT_VOICE_ID } from '../agents/voices';
import { GUIDE_KEYTERMS, guideSystemPrompt } from '../guide/knowledge';
import { GuideAgent } from '../guide/guide-agent';

import {
  DEMO_AGENT_NAME,
  demoLineCall,
  GUIDE_AGENT_NAME,
  isTestRingCall,
  TEST_RING_AGENT_NAME,
} from './demo-line';

it('is the scripted demo agent, capped at two minutes, speaking first', async () => {
  const call = demoLineCall('user_1');
  expect(call).toMatchObject({
    userId: 'user_1',
    agentId: DEMO_AGENT_ID,
    agentName: DEMO_AGENT_NAME,
    protocol: 'cord-rest',
    keyterms: [],
    maxDurationS: DEMO_CALL_MAX_S,
    openingTurn: 'hello',
  });
  expect(call.connector).toBeUndefined();
  const agent = await call.createAgent('call_1');
  expect(agent).toBeInstanceOf(FakeAgentAdapter);
});

it('is the short test line when answered from a test ring', () => {
  const extras = { openingTurn: TEST_RING_TURN };
  expect(isTestRingCall(extras)).toBe(true);
  expect(isTestRingCall({ openingTurn: 'hello' })).toBe(false);
  expect(isTestRingCall()).toBe(false);
  expect(demoLineCall('user_1', extras)).toMatchObject({
    agentName: TEST_RING_AGENT_NAME,
    maxDurationS: TEST_RING_CALL_MAX_S,
    openingTurn: TEST_RING_TURN,
  });
});

const guide = { apiKey: 'fake-anthropic-key', model: 'claude-haiku-5-5', cartesia: true };

it('is the Twring guide when a key is set: Cartesia voice, ten minutes, agent names', async () => {
  const call = demoLineCall('user_1', undefined, guide);
  expect(call).toMatchObject({
    agentId: DEMO_AGENT_ID,
    agentName: GUIDE_AGENT_NAME,
    voiceId: CARTESIA_DEFAULT_VOICE_ID,
    maxDurationS: GUIDE_CALL_MAX_S,
    openingTurn: 'hello',
    keyterms: [...GUIDE_KEYTERMS],
  });
  expect(await call.createAgent('call_1')).toBeInstanceOf(GuideAgent);
});

it('reads the pricing phase at each call, so the switch to live needs no restart', async () => {
  let phase: 'today' | 'live' = 'today';
  const call = demoLineCall('user_1', undefined, { ...guide, pricingPhase: () => phase });
  const before = (await call.createAgent('call_1')) as GuideAgent;
  phase = 'live';
  const after = (await call.createAgent('call_2')) as GuideAgent;
  expect(before['systemPrompt']).toBe(guideSystemPrompt('today'));
  expect(after['systemPrompt']).toBe(guideSystemPrompt('live'));
});

it('keeps the Deepgram default voice for the guide without Cartesia', () => {
  expect(demoLineCall('user_1', undefined, { ...guide, cartesia: false }).voiceId).toBe(
    DEEPGRAM_DEFAULT_VOICE_ID,
  );
});

it('keeps the scripted demo without a key', async () => {
  const call = demoLineCall('user_1');
  expect(call.voiceId).toBe(DEEPGRAM_DEFAULT_VOICE_ID);
  expect(await call.createAgent('call_1')).toBeInstanceOf(FakeAgentAdapter);
});

it('keeps the test ring scripted even with a key', async () => {
  const call = demoLineCall('user_1', { openingTurn: TEST_RING_TURN }, guide);
  expect(call).toMatchObject({
    agentName: TEST_RING_AGENT_NAME,
    voiceId: DEEPGRAM_DEFAULT_VOICE_ID,
    maxDurationS: TEST_RING_CALL_MAX_S,
    openingTurn: TEST_RING_TURN,
  });
  expect(await call.createAgent('call_1')).toBeInstanceOf(FakeAgentAdapter);
});
