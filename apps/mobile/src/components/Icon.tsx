import Svg, { Circle, Line, Path, Polyline, Rect } from 'react-native-svg';
import { callPalette } from '@/theme/tokens';

export const iconNames = [
  'back',
  'chev',
  'chevDown',
  'check',
  'x',
  'add',
  'history',
  'agents',
  'chat',
  'settings',
  'sliders',
  'mic',
  'micOff',
  'volume',
  'phone',
  'phoneDown',
  'phoneMissed',
  'headset',
  'bluetooth',
  'pin',
  'pinOff',
  'computer',
  'globe',
  'copy',
  'share',
  'play',
  'stop',
  'send',
  'info',
  'help',
  'pencil',
  'search',
  'trash',
  'warning',
  'offline',
  'refresh',
  'more',
  'bell',
  'battery',
  'lock',
  'moon',
  'words',
  'wordsOff',
  'reply',
  'star',
  'starFilled',
  'selectText',
] as const;

export type IconName = (typeof iconNames)[number];

const STAR = 'm12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9L7.5 14 3 9.6l6.2-.9L12 3Z';

interface Props {
  name: IconName;
  size?: number;
  color?: string;
  strokeWidth?: number;
}

export function Icon({
  name,
  size = 24,
  color = callPalette.textPrimary,
  strokeWidth = 1.6,
}: Props) {
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      accessible={false}
    >
      {(name === 'words' || name === 'wordsOff') && (
        <Path d="M6 5h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3ZM7 11h4m3 0h3M7 15h7m3 0h0" />
      )}
      {name === 'wordsOff' && <Path d="M3 3l18 18" />}
      {name === 'back' && <Path d="M19 12H5m7 7-7-7 7-7" />}
      {name === 'chev' && <Path d="m9 18 6-6-6-6" />}
      {name === 'chevDown' && <Path d="m6 9 6 6 6-6" />}
      {name === 'check' && <Path d="m5 12 4 4L19 6" />}
      {name === 'x' && <Path d="M18 6 6 18M6 6l12 12" />}
      {name === 'add' && <Path d="M12 5v14M5 12h14" />}
      {name === 'history' && (
        <>
          <Path d="M3 12a9 9 0 1 0 2.6-6.4L3 8" />
          <Path d="M3 3v5h5M12 7v5l3 2" />
        </>
      )}
      {name === 'agents' && (
        <>
          <Circle cx="9" cy="8" r="3" />
          <Path d="M3 20v-2a6 6 0 0 1 12 0v2H3Zm13-15a3 3 0 0 1 0 6m2 4a5 5 0 0 1 3 5h-4" />
        </>
      )}
      {name === 'chat' && (
        <Path d="M20 11.5a8.5 8.5 0 0 1-8.5 8.5 9 9 0 0 1-3.5-.7L3 21l1.7-5A8.5 8.5 0 1 1 20 11.5Z" />
      )}
      {name === 'settings' && (
        <>
          <Path d="M10.3 2h3.4l.6 2.1a8 8 0 0 1 1.7.7l1.9-1 2.4 2.4-1 1.9a8 8 0 0 1 .7 1.7l2 .6v3.4l-2 .6a8 8 0 0 1-.7 1.7l1 1.9-2.4 2.4-1.9-1a8 8 0 0 1-1.7.7l-.6 2.1h-3.4l-.6-2.1a8 8 0 0 1-1.7-.7l-1.9 1-2.4-2.4 1-1.9a8 8 0 0 1-.7-1.7l-2-.6v-3.4l2-.6a8 8 0 0 1 .7-1.7l-1-1.9 2.4-2.4 1.9 1a8 8 0 0 1 1.7-.7z" />
          <Circle cx="12" cy="12" r="3" />
        </>
      )}
      {name === 'sliders' && (
        <>
          <Line x1="4" y1="7" x2="20" y2="7" />
          <Line x1="4" y1="17" x2="20" y2="17" />
          <Circle cx="9" cy="7" r="2" fill={callPalette.background} />
          <Circle cx="16" cy="17" r="2" fill={callPalette.background} />
        </>
      )}
      {name === 'mic' && (
        <>
          <Rect x="9" y="2" width="6" height="12" rx="3" />
          <Path d="M5 10a7 7 0 0 0 14 0M12 17v5m-4 0h8" />
        </>
      )}
      {name === 'micOff' && (
        <>
          <Path d="M9 9v2a3 3 0 0 0 5.1 2.1M15 9V5a3 3 0 0 0-6-.1M5 10a7 7 0 0 0 12 5M19 10a7 7 0 0 1-.7 3.1M12 17v5m-4 0h8M3 3l18 18" />
        </>
      )}
      {name === 'volume' && (
        <>
          <Path d="M11 5 6 9H3v6h3l5 4V5ZM15 9a4 4 0 0 1 0 6M18 6a8 8 0 0 1 0 12" />
        </>
      )}
      {name === 'phone' && (
        <Path d="M5 3h4l1.5 4-2 2a16 16 0 0 0 6.5 6.5l2-2L21 15v4a2 2 0 0 1-2 2A16 16 0 0 1 3 5a2 2 0 0 1 2-2Z" />
      )}
      {name === 'phoneDown' && (
        <Path d="M3 15a15 15 0 0 1 18 0l-2 4-4-1-.5-3a13 13 0 0 0-5 0L9 18l-4 1-2-4Z" />
      )}
      {name === 'phoneMissed' && (
        <Path d="M3 3h6v6M9 3 3 9m2 3 3 1-1 3a13 13 0 0 0 5 5l3-1 1 3a2 2 0 0 0 2 1h2a2 2 0 0 0 2-2 16 16 0 0 0-2-7" />
      )}
      {name === 'headset' && (
        <Path d="M3 13v-2a9 9 0 0 1 18 0v6a4 4 0 0 1-4 4h-4M3 13h4v7H5a2 2 0 0 1-2-2v-5Zm18 0h-4v7h2a2 2 0 0 0 2-2v-5Z" />
      )}
      {name === 'bluetooth' && <Path d="m7 7 10 10-5 4V3l5 4L7 17" />}
      {name === 'pin' && <Path d="M8 3h8M9 3v7l-3 4h12l-3-4V3M12 14v7" />}
      {name === 'pinOff' && <Path d="M8 3h8M9 3v7l-3 4h12l-3-4V3M12 14v7M4 4l16 16" />}
      {name === 'computer' && (
        <>
          <Rect x="3" y="4" width="18" height="14" rx="2" />
          <Path d="M8 22h8m-4-4v4" />
        </>
      )}
      {name === 'globe' && (
        <>
          <Circle cx="12" cy="12" r="9" />
          <Path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18" />
        </>
      )}
      {name === 'copy' && (
        <>
          <Rect x="8" y="8" width="13" height="13" rx="2" />
          <Path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
        </>
      )}
      {name === 'share' && (
        <>
          <Path d="M12 16V3m-5 5 5-5 5 5M4 13v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6" />
        </>
      )}
      {name === 'play' && <Polyline points="8,5 19,12 8,19 8,5" fill={color} stroke="none" />}
      {name === 'stop' && <Rect x="6" y="6" width="12" height="12" rx="2" />}
      {name === 'send' && <Path d="m3 20 18-8L3 4l2 7 9 1-9 1-2 7Z" />}
      {name === 'info' && (
        <>
          <Circle cx="12" cy="12" r="9" />
          <Path d="M12 11v5m0-8h.01" />
        </>
      )}
      {name === 'help' && (
        <>
          <Circle cx="12" cy="12" r="9" />
          <Path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7m0 3h.01" />
        </>
      )}
      {name === 'pencil' && <Path d="m15 5 4 4M4 20l4.5-1 11-11a2.1 2.1 0 0 0-3-3l-11 11L4 20Z" />}
      {name === 'search' && (
        <>
          <Circle cx="11" cy="11" r="7" />
          <Path d="m20 20-4-4" />
        </>
      )}
      {name === 'trash' && (
        <>
          <Path d="M3 6h18" />
          <Path d="M8 6V4h8v2" />
          <Path d="M19 6l-1 14H6L5 6" />
          <Path d="M10 11v6M14 11v6" />
        </>
      )}
      {name === 'warning' && (
        <>
          <Path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
          <Path d="M12 9v4M12 17h.01" />
        </>
      )}
      {name === 'offline' && (
        <>
          <Path d="M5 12.6a10 10 0 0 1 4.2-2.4M14.6 10.1A10 10 0 0 1 19 12.6" />
          <Path d="M2 8.8a15 15 0 0 1 4.6-2.9M11 4.8a15 15 0 0 1 11 4" />
          <Path d="M8.5 16.1a5 5 0 0 1 7 0M12 20h.01" />
          <Path d="M3.5 3.5l17 17" />
        </>
      )}
      {name === 'refresh' && (
        <>
          <Path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" />
          <Path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" />
          <Path d="M21 3v5h-5M3 21v-5h5" />
        </>
      )}
      {name === 'more' && (
        <>
          <Circle cx="5" cy="12" r="1" />
          <Circle cx="12" cy="12" r="1" />
          <Circle cx="19" cy="12" r="1" />
        </>
      )}
      {name === 'bell' && (
        <>
          <Path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <Path d="M10.3 21a1.9 1.9 0 0 0 3.4 0" />
        </>
      )}
      {name === 'battery' && (
        <>
          <Rect x="2" y="7" width="17" height="10" rx="2" />
          <Path d="M22 11v2M6 10v4M10 10v4" />
        </>
      )}
      {name === 'lock' && (
        <>
          <Rect x="4" y="11" width="16" height="10" rx="2" />
          <Path d="M8 11V7a4 4 0 0 1 8 0v4" />
        </>
      )}
      {name === 'reply' && <Path d="M9 7 4 12l5 5M4 12h10a6 6 0 0 1 6 6v1" />}
      {name === 'star' && <Path d={STAR} />}
      {name === 'starFilled' && <Path d={STAR} fill={color} />}
      {name === 'selectText' && (
        <Path d="M4 8V6a2 2 0 0 1 2-2h2m8 0h2a2 2 0 0 1 2 2v2m0 8v2a2 2 0 0 1-2 2h-2m-8 0H6a2 2 0 0 1-2-2v-2M8.5 9h7M12 9v7" />
      )}
      {name === 'moon' && <Path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />}
    </Svg>
  );
}
