import type { AndroidConfig } from 'expo/config-plugins.js';
import { describe, expect, it } from 'vitest';

import { removeScreenShareService, SCREEN_SHARE_SERVICE } from './withoutScreenShare.ts';

type Manifest = AndroidConfig.Manifest.AndroidManifest;

const manifest = (): Manifest => ({
  manifest: {
    $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
    queries: [],
    application: [
      {
        $: { 'android:name': '.MainApplication' },
        service: [{ $: { 'android:name': 'expo.modules.cordcallservice.CallForegroundService' } }],
      },
    ],
  },
});

describe('the WebRTC screen-share service is left out (Play foreground service declaration)', () => {
  it('marks it for removal from the merged manifest and keeps the call service', () => {
    const result = removeScreenShareService(manifest());
    expect(result.manifest.$['xmlns:tools']).toBe('http://schemas.android.com/tools');
    const services = result.manifest.application?.[0]?.service ?? [];
    expect(services.map((service) => service.$)).toEqual([
      { 'android:name': 'expo.modules.cordcallservice.CallForegroundService' },
      { 'android:name': SCREEN_SHARE_SERVICE, 'tools:node': 'remove' },
    ]);
  });

  it('does not add it twice when the plugin runs again', () => {
    const twice = removeScreenShareService(removeScreenShareService(manifest()));
    const services = twice.manifest.application?.[0]?.service ?? [];
    expect(services.filter((s) => s.$['android:name'] === SCREEN_SHARE_SERVICE)).toHaveLength(1);
  });
});
