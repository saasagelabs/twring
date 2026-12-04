import { useNavigation } from 'expo-router';
import { useCallback, useEffect, useRef } from 'react';
import { BackHandler } from 'react-native';

/**
 * While `active`, Android hardware Back and the iOS swipe-back call `onAttempt` instead of leaving
 * (the header Back is the screen's own). The returned function leaves for real: it lets the
 * navigation through, then runs the given leave.
 */
export function useLeaveGuard(active: boolean, onAttempt: () => void): (leave: () => void) => void {
  const navigation = useNavigation();
  const bypass = useRef(false);
  const attempt = useRef(onAttempt);

  useEffect(() => {
    attempt.current = onAttempt;
  });

  useEffect(() => {
    if (!active) return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      attempt.current();
      return true;
    });
    const unsubscribe = navigation.addListener('beforeRemove', (event) => {
      if (bypass.current) return;
      event.preventDefault();
      attempt.current();
    });
    return () => {
      back.remove();
      unsubscribe();
    };
  }, [active, navigation]);

  return useCallback((leave: () => void) => {
    bypass.current = true;
    leave();
  }, []);
}
