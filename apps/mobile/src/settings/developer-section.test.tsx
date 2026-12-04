import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-router', () => ({ router: { push: vi.fn() } }));
vi.mock('@/call/start', () => ({ startCall: vi.fn() }));
vi.mock('@/components/SettingsGroup', () => ({
  SettingsGroup: 'SettingsGroup',
  SettingsRow: 'SettingsRow',
}));
vi.mock('@/config/env', () => ({ mobileEnv: { ok: false } }));
vi.mock('@/servers/active', () => ({ activeServerUrl: () => '' }));

import { DeveloperSection } from './sections/DeveloperSection';

function labels(node: ReactNode): string[] {
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<{ label?: string; children?: ReactNode }>;
  return [
    ...(element.props.label !== undefined ? [element.props.label] : []),
    ...Children.toArray(element.props.children).flatMap(labels),
  ];
}
const group = { id: 'developer', title: 'Developer', rows: ['developer'] } as const;

describe('Developer group', () => {
  it('shows the Component gallery only where its route exists (__DEV__)', () => {
    vi.stubGlobal('__DEV__', false);
    expect(labels(DeveloperSection({ group: { ...group, rows: ['developer'] } }))).not.toContain(
      'Component gallery',
    );
    vi.stubGlobal('__DEV__', true);
    expect(labels(DeveloperSection({ group: { ...group, rows: ['developer'] } }))).toContain(
      'Component gallery',
    );
  });
});
