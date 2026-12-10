import { describe, expect, it } from 'vitest';

import { productFor } from './products';

describe('productFor', () => {
  it('maps every product in the sheet', () => {
    const plus = { kind: 'subscription', plan: 'plus', founding: false };
    const founding = { kind: 'subscription', plan: 'plus', founding: true };
    const pro = { kind: 'subscription', plan: 'pro', founding: false };
    expect(productFor('twring_plus_monthly')).toEqual(plus);
    expect(productFor('twring_plus_founding_monthly')).toEqual(founding);
    expect(productFor('twring_pro_monthly')).toEqual(pro);
    expect(productFor('twring_plus:monthly')).toEqual(plus);
    expect(productFor('twring_plus:founding-monthly')).toEqual(founding);
    expect(productFor('twring_pro:monthly')).toEqual(pro);
    expect(productFor('twring_topup_minutes')).toEqual({ kind: 'topup', seconds: 6000 });
  });
  it('knows nothing else', () => {
    expect(productFor('something_else')).toBeUndefined();
    expect(productFor('twring_plus')).toBeUndefined();
    expect(productFor('')).toBeUndefined();
  });
});
