import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';

import { supportsPlanErrors } from './client-version';

const req = (headers: FastifyRequest['headers']): Pick<FastifyRequest, 'headers'> => ({ headers });
const min = { android: 80, ios: 70 };

describe('supportsPlanErrors', () => {
  it('new app builds get plan error codes, old builds and unknown clients do not', () => {
    expect(supportsPlanErrors(req({ 'x-app-version': '0.1.0 (80) android' }), min)).toBe(true);
    expect(supportsPlanErrors(req({ 'x-app-version': '0.1.0 (79) android' }), min)).toBe(false);
    expect(supportsPlanErrors(req({ 'x-app-version': '0.1.0 (80) ios' }), min)).toBe(true);
    expect(supportsPlanErrors(req({ 'x-app-version': '0.1.0 ios' }), min)).toBe(false);
    expect(supportsPlanErrors(req({ 'x-app-version': '0.1.0 (999) android' }), {})).toBe(false);
    expect(supportsPlanErrors(req({}), min)).toBe(false);
  });

  it('a connector that sends its version header is new', () => {
    expect(supportsPlanErrors(req({ 'x-twring-connector-version': '0.9.0' }), min)).toBe(true);
  });

  it('checks the minimum for the platform the header names', () => {
    expect(supportsPlanErrors(req({ 'x-app-version': '0.1.0 (75) ios' }), min)).toBe(true);
    expect(supportsPlanErrors(req({ 'x-app-version': '0.1.0 (75) android' }), min)).toBe(false);
    expect(supportsPlanErrors(req({ 'x-app-version': '0.1.0 (90) ios' }), { android: 80 })).toBe(
      false,
    );
  });

  it('counts a build exactly at the minimum as new on both platforms', () => {
    expect(supportsPlanErrors(req({ 'x-app-version': '0.1.0 (70) ios' }), min)).toBe(true);
    expect(supportsPlanErrors(req({ 'x-app-version': '0.1.0 (69) ios' }), min)).toBe(false);
    expect(supportsPlanErrors(req({ 'x-app-version': '0.1.0 (080) android' }), min)).toBe(true);
    expect(supportsPlanErrors(req({ 'x-app-version': '1.0.0 (80) android' }), min)).toBe(true);
  });

  it('lets the connector header win over an old app version', () => {
    expect(
      supportsPlanErrors(
        req({ 'x-app-version': '0.1.0 (1) android', 'x-twring-connector-version': '0.9.0' }),
        min,
      ),
    ).toBe(true);
  });

  it('treats anything malformed as old', () => {
    for (const value of [
      '',
      '0.1.0 (80) web',
      '0.1.0 (80) Android',
      '0.1.0 (abc) android',
      '0.1.0 (80) android ',
      ' 0.1.0 (80) android',
      '0.1.0 (1234567890) android',
      '(80) android',
    ]) {
      expect(supportsPlanErrors(req({ 'x-app-version': value }), min)).toBe(false);
    }
    expect(supportsPlanErrors(req({ 'x-app-version': ['0.1.0 (80) android'] }), min)).toBe(false);
    expect(supportsPlanErrors(req({ 'x-twring-connector-version': '' }), min)).toBe(false);
  });
});
