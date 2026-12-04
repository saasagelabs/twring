import * as SplashScreen from 'expo-splash-screen';

import { armSplashSafety, createSplashHandoff } from './splash';

/** The app's one splash handoff: the first screen to lay out calls `ready`. */
export const appSplash = createSplashHandoff({
  hide: () => SplashScreen.hide(),
  setOptions: (options) => SplashScreen.setOptions(options),
});
armSplashSafety(appSplash);
