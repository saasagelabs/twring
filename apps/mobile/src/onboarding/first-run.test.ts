import { DEMO_AGENT_ID } from '@twring/contracts';
import { beforeEach, expect, it } from 'vitest';

import {
  clearDemoFromFirstRun,
  connectParamsAfterDemo,
  DEMO_TARGET,
  demoFromFirstRun,
  isFirstRunParam,
  markDemoFromFirstRun,
  WELCOME_COPY,
} from './first-run';

beforeEach(() => clearDemoFromFirstRun());

it('connect params carry firstRun only when the demo came from first run', () => {
  expect(connectParamsAfterDemo(true)).toEqual({ firstRun: '1' });
  expect(connectParamsAfterDemo(false)).toEqual({});
});

it('calls the guide line as Twring guide', () => {
  expect(DEMO_TARGET).toEqual({ agentId: DEMO_AGENT_ID, name: 'Twring guide' });
});

it('remembers that the demo came from first run until cleared', () => {
  expect(demoFromFirstRun()).toBe(false);
  markDemoFromFirstRun();
  expect(demoFromFirstRun()).toBe(true);
  clearDemoFromFirstRun();
  expect(demoFromFirstRun()).toBe(false);
});

it('reads the first-run route param strictly', () => {
  expect(isFirstRunParam('1')).toBe(true);
  expect(isFirstRunParam(['1'])).toBe(false);
  expect(isFirstRunParam(undefined)).toBe(false);
});

it('keeps the welcome words of the spec', () => {
  expect(WELCOME_COPY).toMatchObject({
    title: 'Call the agent you already use.',
    connect: 'Connect my agent',
    demo: 'Talk to the Twring guide',
    caption: 'Ask it anything about Twring.',
  });
});
