import { normalizeTypedPairCode } from '@twring/contracts';
import { describe, expect, it } from 'vitest';
import { PRIVATE_CODE_EXAMPLE, codeHint } from './code-copy';

describe('code copy', () => {
  it('the hint ends with the example it names', () => {
    expect(codeHint(PRIVATE_CODE_EXAMPLE)).toBe('For example 7KQ2-M9XD-4HTP-W3RV');
  });

  it('the typed-code normaliser accepts the shown private example', () => {
    expect(normalizeTypedPairCode(PRIVATE_CODE_EXAMPLE)).toBe('7KQ2M9XD4HTPW3RV');
  });
});
