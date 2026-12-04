import { requireOptionalNativeModule } from 'expo';

/** Older builds have no setSecureScreen: a missing module or function is just "off". */
interface SecureScreenModule {
  setSecureScreen?(on: boolean): void;
}

const native = requireOptionalNativeModule<SecureScreenModule>('CordCallService');

export function setSecureScreen(on: boolean): void {
  try {
    native?.setSecureScreen?.(on);
  } catch {
    // Never take the screen down over a flag.
  }
}
