import { withAppDelegate, type ConfigPlugin } from 'expo/config-plugins.js'; // .js: Node loads this file natively (type stripping)

/** Posted by CordReactRoot (modules/cord-call-service/ios/CordReactRoot.swift); both sides use this name. */
export const START_WITHOUT_SCENE = 'CordStartReactWithoutScene';

const ANCHOR = /^([ \t]*)reactNativeFactory = factory[ \t]*(\r?\n)/m;

/**
 * With the UIKit scene life cycle (ios.enableSceneSupport) React Native starts when a scene
 * connects. A VoIP ring that wakes a closed app may connect none, and an answered ring would never
 * reach JS. AppDelegate owns the React Native factory, so it starts React when the ring asks for it.
 */
export function addStartWithoutScene(contents: string): string {
  if (contents.includes(START_WITHOUT_SCENE)) return contents;
  if (!ANCHOR.test(contents)) {
    throw new Error(
      'withReactWithoutScene: no "reactNativeFactory = factory" line in AppDelegate.swift. Without it a ring to a closed iPhone app would never connect.',
    );
  }
  return contents.replace(ANCHOR, (line, indent: string, eol: string) => {
    const added = [
      '// Twring: a ring can wake the closed app with no scene (CordReactRoot.swift asks for this).',
      'NotificationCenter.default.addObserver(',
      `  forName: Notification.Name("${START_WITHOUT_SCENE}"), object: nil, queue: nil`,
      ') { [weak factory] _ in',
      '  factory?.startReactNative(withModuleName: "main", in: nil, launchOptions: nil)',
      '}',
    ];
    return line + added.map((text) => indent + text + eol).join('');
  });
}

const withReactWithoutScene: ConfigPlugin = (config) =>
  withAppDelegate(config, (mod) => {
    mod.modResults.contents = addStartWithoutScene(mod.modResults.contents);
    return mod;
  });

export default withReactWithoutScene;
