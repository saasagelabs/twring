/**
 * Whether the photo library is blocked for good, so the picker should not be tried. Android's
 * system picker needs no permission (and the app declares no storage permission), so it is never
 * blocked there; iOS (photo-library.ios.ts) overrides this file.
 */
export function photosBlocked(): Promise<boolean> {
  return Promise.resolve(false);
}
