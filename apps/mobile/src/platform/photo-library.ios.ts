import * as ImagePicker from 'expo-image-picker';

/** Blocked only when denied and iOS will not ask again; otherwise the picker is simply launched. */
export async function photosBlocked(): Promise<boolean> {
  const permission = await ImagePicker.getMediaLibraryPermissionsAsync();
  return !permission.granted && !permission.canAskAgain;
}
