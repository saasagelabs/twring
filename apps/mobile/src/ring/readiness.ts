import type { MicrophonePermission } from '@/call/transport';
import type { RingPermissions } from '@/platform/ring';

export type ReadinessId = 'notifications' | 'microphone' | 'fullScreen' | 'battery' | 'dnd';

export interface ReadinessRow {
  id: ReadinessId;
  icon: 'bell' | 'mic' | 'lock' | 'battery' | 'moon';
  title: string;
  reason: string;
  hint?: string;
  done: boolean;
  optional: boolean;
}

export interface ReadinessInput {
  platform: 'android' | 'ios';
  /** False when this build cannot ring at all (no native module). */
  ringSupported: boolean;
  ring: RingPermissions;
  microphone: MicrophonePermission;
  /** Android `Platform.constants.Manufacturer`. */
  manufacturer?: string;
}

/** Brands whose own battery savers stop rings even with Android's setting on. */
const AGGRESSIVE = [
  'xiaomi',
  'redmi',
  'poco',
  'samsung',
  'huawei',
  'honor',
  'oppo',
  'realme',
  'vivo',
  'oneplus',
];

function brandLine(manufacturer: string | undefined): string {
  const brand = manufacturer?.trim();
  if (brand === undefined || !AGGRESSIVE.includes(brand.toLowerCase())) return '';
  const name = brand.charAt(0).toUpperCase() + brand.slice(1);
  return ` On ${name} phones, also turn off the phone's own battery saver for Twring.`;
}

/** What must be allowed for calls to ring and connect, in the order the user should allow them. */
export function readinessRows(input: ReadinessInput): ReadinessRow[] {
  const microphone: ReadinessRow = {
    id: 'microphone',
    icon: 'mic',
    title: 'Microphone',
    reason: 'So your agent can hear you on a call.',
    done: input.microphone === 'granted',
    optional: false,
  };
  if (!input.ringSupported) return [microphone];
  const notifications: ReadinessRow = {
    id: 'notifications',
    icon: 'bell',
    title: 'Notifications',
    reason: 'So your agents can ring you.',
    done: input.ring.notifications && input.ring.channel,
    optional: false,
  };
  if (input.platform === 'ios') return [notifications, microphone];
  return [
    notifications,
    microphone,
    {
      id: 'fullScreen',
      icon: 'lock',
      title: 'Calls on the lock screen',
      reason: 'So a ring fills the screen, even when the phone is locked.',
      done: input.ring.fullScreen,
      optional: false,
    },
    {
      id: 'battery',
      icon: 'battery',
      title: 'Battery: unrestricted',
      reason: "So your phone doesn't put Twring to sleep and miss a ring.",
      hint: `Tap Battery, then Unrestricted.${brandLine(input.manufacturer)}`,
      done: input.ring.battery,
      optional: false,
    },
    {
      id: 'dnd',
      icon: 'moon',
      title: 'Ring in Do Not Disturb',
      reason: 'Optional. Lets agent calls ring when Do Not Disturb is on.',
      hint: 'Turn on "Override Do Not Disturb".',
      done: input.ring.dndBypass,
      optional: true,
    },
  ];
}

/** Required rows still to allow: the "1 thing to fix" count in Settings. */
export function thingsToFix(rows: readonly ReadinessRow[]): number {
  return rows.filter((row) => !row.optional && !row.done).length;
}

/** The value of Settings > Ready to ring. */
export function readyToRingValue(rows: readonly ReadinessRow[]): string {
  const count = thingsToFix(rows);
  if (count === 0) return 'All set';
  return count === 1 ? '1 thing to fix' : `${count} things to fix`;
}
