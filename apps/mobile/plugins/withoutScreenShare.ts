import { AndroidConfig, withAndroidManifest, type ConfigPlugin } from 'expo/config-plugins.js'; // .js: Node loads this file natively (type stripping)

/** react-native-webrtc's screen-capture service. Twring never shares a screen. */
export const SCREEN_SHARE_SERVICE = 'com.oney.WebRTCModule.MediaProjectionService';

/**
 * Leaves the WebRTC screen-share service out of the merged manifest. Play asks about every
 * foreground service type an app declares, and this one (mediaProjection) is never used: calls
 * run in Twring's own microphone service.
 */
export function removeScreenShareService(
  manifest: AndroidConfig.Manifest.AndroidManifest,
): AndroidConfig.Manifest.AndroidManifest {
  manifest.manifest.$['xmlns:tools'] = 'http://schemas.android.com/tools';
  const application = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
  const services = (application.service ??= []);
  if (!services.some((service) => service.$['android:name'] === SCREEN_SHARE_SERVICE)) {
    services.push({ $: { 'android:name': SCREEN_SHARE_SERVICE, 'tools:node': 'remove' } });
  }
  return manifest;
}

const withoutScreenShare: ConfigPlugin = (config) =>
  withAndroidManifest(config, (mod) => {
    mod.modResults = removeScreenShareService(mod.modResults);
    return mod;
  });

export default withoutScreenShare;
