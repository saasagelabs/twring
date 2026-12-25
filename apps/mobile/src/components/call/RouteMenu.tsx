import { useEffect, useRef } from 'react';
import { Platform, type View } from 'react-native';

import { AudioMenu, AudioMenuRows, routeIcon } from './AudioMenu';
import type { AudioMenuLayout } from './audio-menu-layout';
import { audioRoutes, useAudioRoutes } from '@/call/session';
import { showAudioRoutePicker } from '@/platform/audio-route';

/** The live call's audio menu: its outputs, and on iPhone the way to Apple's own picker. */
export function RouteMenu({
  visible,
  layout,
  onClose,
  onGone,
}: {
  visible: boolean;
  layout: AudioMenuLayout;
  onClose: () => void;
  /** The menu has left and nothing else opens in its place. */
  onGone: () => void;
}) {
  const { outputs, current } = useAudioRoutes();
  const focusRef = useRef<View>(null);
  // Apple's picker opens once the menu is gone. Opening the menu again takes the request back.
  const openPicker = useRef(false);
  useEffect(() => {
    if (visible) openPicker.current = false;
  }, [visible]);
  return (
    <AudioMenu
      visible={visible}
      layout={layout}
      icon={routeIcon(current)}
      focusRef={focusRef}
      onClose={onClose}
      onDismiss={() => {
        if (!openPicker.current) {
          onGone();
          return;
        }
        openPicker.current = false;
        void audioRoutes.choose('earpiece').then(showAudioRoutePicker);
      }}
    >
      <AudioMenuRows
        outputs={outputs}
        current={current}
        focusRef={focusRef}
        onChoose={(output) => {
          void audioRoutes.choose(output);
          onClose();
        }}
        onMore={
          Platform.OS === 'ios'
            ? () => {
                openPicker.current = true;
                onClose();
              }
            : undefined
        }
      />
    </AudioMenu>
  );
}
