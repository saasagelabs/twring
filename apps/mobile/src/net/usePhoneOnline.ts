import { PHONE_OFFLINE_LABEL } from './phone-offline-label';
import { useNetInfo, type NetInfoState } from '@react-native-community/netinfo';

export { PHONE_OFFLINE_LABEL };

/**
 * False only when the phone reports no connection. Unknown (null, as at start) counts as
 * online, so headers never flicker to offline before the first reading.
 */
export function phoneOnlineFrom(state: Pick<NetInfoState, 'isConnected'>): boolean {
  return state.isConnected !== false;
}

/** Whether this phone itself has a network connection (the computer's state is separate). */
export function usePhoneOnline(): boolean {
  return phoneOnlineFrom(useNetInfo());
}
