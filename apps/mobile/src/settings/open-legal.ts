import { Linking } from 'react-native';

export const LEGAL_OPEN_FAILED =
  "Couldn't open that page. Check your connection, or visit twring.com in your browser.";

/** Opens a legal page in the browser; resolves to a plain notice when it cannot, else undefined. */
export async function openLegal(url: string): Promise<string | undefined> {
  try {
    await Linking.openURL(url);
    return undefined;
  } catch {
    return LEGAL_OPEN_FAILED;
  }
}
