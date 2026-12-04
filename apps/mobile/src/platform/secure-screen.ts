/**
 * Hides the screen from screenshots, screen recording and the app switcher while secret words are
 * shown. Android (secure-screen.android.ts) and iOS (secure-screen.ios.ts) override this file;
 * elsewhere it does nothing.
 */
export function setSecureScreen(_on: boolean): void {}
