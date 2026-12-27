import { describe, expect, it } from 'vitest';

import { rowDivider, rowsOf, settingsGroups, type SettingsState } from './groups';

const hosted: SettingsState = {
  signedIn: true,
  selfhosted: false,
  demo: 'on',
  voiceAccounts: true,
  hasAgents: true,
  privateChats: true,
  devBuild: false,
  billingOn: false,
  identity: false,
};
const titles = (state: SettingsState) => settingsGroups(state).map((group) => group.title);

describe('settingsGroups', () => {
  it('hosted accounts with billing on see a Plan row in You; self-host never does', () => {
    const you = (state: Partial<SettingsState>) =>
      rowsOf(settingsGroups({ ...hosted, ...state }), 'you');
    expect(you({ billingOn: true })).toEqual(['signed-in-as', 'plan', 'sign-out']);
    expect(you({ selfhosted: true, billingOn: true })).not.toContain('plan');
    expect(you({ billingOn: false })).not.toContain('plan');
  });

  it('shows the username and Twring ID only where the server gives them', () => {
    const you = (state: Partial<SettingsState>) =>
      rowsOf(settingsGroups({ ...hosted, ...state }), 'you');
    expect(you({ identity: true })).toEqual(['signed-in-as', 'username', 'twring-id', 'sign-out']);
    expect(you({ identity: false })).toEqual(['signed-in-as', 'sign-out']);
    expect(you({ identity: true, selfhosted: true })).toEqual([]);
  });

  it('hosted, signed in: the spec order and exact titles', () => {
    expect(titles(hosted)).toEqual([
      'You',
      'Calls',
      'Language',
      'AI apps',
      'Help',
      'Privacy and data',
      'Advanced',
      'About',
    ]);
  });

  it('lists each group rows in the spec order', () => {
    const groups = settingsGroups(hosted);
    expect(rowsOf(groups, 'help')).toEqual(['demo-call', 'feedback', 'privacy']);
    expect(rowsOf(groups, 'advanced')).toEqual(['voice-service', 'private-chats', 'own-server']);
    expect(rowsOf(groups, 'you')).toEqual(['signed-in-as', 'sign-out']);
    expect(rowsOf(groups, 'privacy-data')).toEqual([
      'privacy-summary',
      'delete-data',
      'delete-account',
    ]);
    expect(rowsOf(groups, 'about')).toEqual(['version', 'terms', 'privacy-policy', 'licences']);
  });

  it('keeps the demo row when the line is used up, and drops it when switched off', () => {
    expect(rowsOf(settingsGroups({ ...hosted, demo: 'exhausted' }), 'help')).toContain('demo-call');
    expect(rowsOf(settingsGroups({ ...hosted, demo: 'off' }), 'help')).toEqual([
      'feedback',
      'privacy',
    ]);
  });

  it('keeps the demo out of Help until the user has an agent, or while that is unknown', () => {
    expect(rowsOf(settingsGroups({ ...hosted, hasAgents: false }), 'help')).toEqual([
      'feedback',
      'privacy',
    ]);
  });

  it('Advanced shows only what applies, and no empty group', () => {
    const plain = settingsGroups({ ...hosted, voiceAccounts: false, privateChats: false });
    expect(rowsOf(plain, 'advanced')).toEqual(['own-server']);
    const none = { ...hosted, selfhosted: true, voiceAccounts: false, privateChats: false };
    expect(titles(none)).not.toContain('Advanced');
  });

  it('self-hosted: the Your server card first, no Twring-only rows', () => {
    const state = { ...hosted, selfhosted: true };
    const groups = settingsGroups(state);
    expect(groups[0]?.id).toBe('your-server');
    expect(titles(state)).toEqual([
      'Your server',
      'Calls',
      'Language',
      'Help',
      'Privacy and data',
      'Advanced',
      'About',
    ]);
    expect(rowsOf(groups, 'help')).toEqual(['privacy']);
    expect(rowsOf(groups, 'privacy-data')).not.toContain('delete-account');
    expect(rowsOf(groups, 'advanced')).toEqual(['private-chats']);
  });

  it('signed out: only the data and About groups, with Privacy under Help', () => {
    const groups = settingsGroups({ ...hosted, signedIn: false, privateChats: false });
    expect(groups.map((group) => group.id)).toEqual(['calls', 'help', 'privacy-data', 'about']);
    expect(rowsOf(groups, 'help')).toEqual(['privacy']);
  });

  it('Developer comes last, on dev builds only', () => {
    expect(titles(hosted)).not.toContain('Developer');
    expect(titles({ ...hosted, devBuild: true }).at(-1)).toBe('Developer');
  });

  it('the last row of a group draws no divider', () => {
    expect(rowDivider(['demo-call', 'privacy'], 'privacy')).toBe(false);
    expect(rowDivider(['demo-call', 'privacy'], 'demo-call')).toBe(true);
  });
});
