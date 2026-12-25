import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { AccessibilityInfo, useWindowDimensions, type View } from 'react-native';

import { pinnedAgents } from '@/agents/pins';
import { pinMenuLayout, type PinMenuLayout } from '@/components/pin-menu-layout';
import { playMenuFeedback } from '@/platform/haptics';

interface PinTarget {
  id: string;
  name: string;
}

/** Pinned agents, and the menu a long press opens. `listed` are the agents on screen now. */
export function usePinMenu(listed: readonly string[]) {
  const pins = useSyncExternalStore(pinnedAgents.subscribe, pinnedAgents.snapshot);
  const { fontScale } = useWindowDimensions();
  const frame = useRef<View | null>(null);
  const rows = useRef(new Map<string, View>());
  const bodyTop = useRef(0);
  // The pressed agent while its row is measured: a scroll that starts meanwhile drops it.
  const pressed = useRef<string | undefined>(undefined);
  // The agent whose pin changes once the menu has left, so the list never moves under it.
  const chosen = useRef<string | undefined>(undefined);
  const [open, setOpen] = useState(false);
  // Kept for the closing fade.
  const [menu, setMenu] = useState<{ agent: PinTarget; pinned: boolean; layout: PinMenuLayout }>();

  const close = useCallback(() => {
    pressed.current = undefined;
    setOpen(false);
  }, []);
  useFocusEffect(useCallback(() => close, [close]));
  if (open && menu !== undefined && !listed.includes(menu.agent.id)) setOpen(false);

  /** Both are measured in the window, so Android's status bar offset cancels out. */
  const measure = (agent: PinTarget, then: (layout: PinMenuLayout) => void) => {
    frame.current?.measureInWindow((_x, frameY, width, height) => {
      rows.current.get(agent.id)?.measureInWindow((_rowX, rowY, _rowWidth, rowHeight) => {
        if (height <= 0 || rowHeight <= 0) return;
        then(
          pinMenuLayout({
            frame: { width, height },
            row: { y: rowY - frameY, height: rowHeight },
            top: bodyTop.current,
            fontScale,
          }),
        );
      });
    });
  };

  return {
    ready: pins.ready,
    pinned: pins.ids,
    /** The Agents screen's own view, which the menu is placed in. */
    setFrame: (view: View | null) => {
      frame.current = view;
    },
    open,
    menu,
    close,
    setBodyTop: (top: number) => {
      bodyTop.current = top;
    },
    /** The view around one agent's row, measured when its menu opens. */
    setRow: (id: string, view: View | null) => {
      if (view) rows.current.set(id, view);
      else rows.current.delete(id);
    },
    /** A new message or notice can move the row while its menu is open: the menu goes with it. */
    listMoved: () => {
      if (!open || menu === undefined) return;
      const { id } = menu.agent;
      measure(menu.agent, (layout) =>
        setMenu((now) => (now?.agent.id === id ? { ...now, layout } : now)),
      );
    },
    show: (agent: PinTarget) => {
      const pinned = pins.ids.includes(agent.id);
      pressed.current = agent.id;
      measure(agent, (layout) => {
        if (pressed.current !== agent.id) return;
        chosen.current = undefined;
        setMenu({ agent: { id: agent.id, name: agent.name }, pinned, layout });
        setOpen(true);
        playMenuFeedback();
      });
    },
    choose: () => {
      chosen.current = menu?.agent.id;
      close();
    },
    dismissed: () => {
      if (chosen.current !== undefined) pinnedAgents.toggle(chosen.current);
      chosen.current = undefined;
    },
    /** The screen reader's own action, without the menu. */
    toggle: (id: string) => {
      const pinned = pins.ids.includes(id);
      pinnedAgents.toggle(id);
      AccessibilityInfo.announceForAccessibility(pinned ? 'Unpinned' : 'Pinned to top');
    },
  };
}
