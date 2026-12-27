/**
 * The order and contents of the Settings screen, as data (UX spec 5.13). The screen renders one
 * section per group id; a group with no rows is left out. Later tasks add rows to a group here and
 * to its section in `sections/`.
 */
export type GroupId =
  | 'your-server'
  | 'you'
  | 'calls'
  | 'language'
  | 'ai-apps'
  | 'help'
  | 'privacy-data'
  | 'advanced'
  | 'about'
  | 'developer';

export type RowId =
  | 'your-server'
  | 'signed-in-as'
  | 'username'
  | 'twring-id'
  | 'plan'
  | 'sign-out'
  | 'calls'
  | 'language'
  | 'connected-apps'
  | 'demo-call'
  | 'feedback'
  | 'privacy'
  | 'privacy-summary'
  | 'delete-data'
  | 'delete-account'
  | 'voice-service'
  | 'private-chats'
  | 'own-server'
  | 'version'
  | 'terms'
  | 'privacy-policy'
  | 'licences'
  | 'developer';

export interface SettingsState {
  signedIn: boolean;
  selfhosted: boolean;
  /** The built-in demo line: on, used up for today, or switched off. */
  demo: 'on' | 'exhausted' | 'off';
  /** The server accepts the user's own voice accounts (a 404 means it does not). */
  voiceAccounts: boolean;
  /** The user has connected at least one agent; false while the list is unknown. */
  hasAgents: boolean;
  /** Private chats are on for this account. */
  privateChats: boolean;
  devBuild: boolean;
  /** Twring's paid plans are live for this account (the server says billing is 'on'). */
  billingOn: boolean;
  /** The server gives this account a Twring ID and username (a 404 means it does not). */
  identity: boolean;
}

export interface SettingsGroupSpec {
  id: GroupId;
  title: string;
  rows: RowId[];
}

/**
 * The demo is an Agents row until the first agent is connected (spec 5.4); only then does it
 * move to Help as "Call the Twring guide".
 * Twring-only rows: a self-hosted server has no accounts, apps or demo line behind it. */
export function settingsGroups(state: SettingsState): SettingsGroupSpec[] {
  const hosted = state.signedIn && !state.selfhosted;
  const groups: SettingsGroupSpec[] = [
    { id: 'your-server', title: 'Your server', rows: state.selfhosted ? ['your-server'] : [] },
    {
      id: 'you',
      title: 'You',
      rows: hosted
        ? [
            'signed-in-as',
            ...(state.identity ? (['username', 'twring-id'] as const) : []),
            ...(state.billingOn ? (['plan'] as const) : []),
            'sign-out',
          ]
        : [],
    },
    { id: 'calls', title: 'Calls', rows: ['calls'] },
    { id: 'language', title: 'Language', rows: state.signedIn ? ['language'] : [] },
    { id: 'ai-apps', title: 'AI apps', rows: hosted ? ['connected-apps'] : [] },
    {
      id: 'help',
      title: 'Help',
      rows: [
        ...(hosted && state.hasAgents && state.demo !== 'off' ? (['demo-call'] as const) : []),
        ...(hosted ? (['feedback'] as const) : []),
        'privacy',
      ],
    },
    {
      id: 'privacy-data',
      title: 'Privacy and data',
      rows: ['privacy-summary', 'delete-data', ...(hosted ? (['delete-account'] as const) : [])],
    },
    {
      id: 'advanced',
      title: 'Advanced',
      rows: [
        ...(hosted && state.voiceAccounts ? (['voice-service'] as const) : []),
        ...(state.signedIn && state.privateChats ? (['private-chats'] as const) : []),
        ...(hosted ? (['own-server'] as const) : []),
      ],
    },
    { id: 'about', title: 'About', rows: ['version', 'terms', 'privacy-policy', 'licences'] },
    { id: 'developer', title: 'Developer', rows: state.devBuild ? ['developer'] : [] },
  ];
  return groups.filter((group) => group.rows.length > 0);
}

/** The ids of a group's rows, or none when the group is not shown. */
export function rowsOf(groups: SettingsGroupSpec[], id: GroupId): RowId[] {
  return groups.find((group) => group.id === id)?.rows ?? [];
}

/** Whether a row draws its divider: every row but the last one in its group. */
export function rowDivider(rows: RowId[], id: RowId): boolean {
  return rows[rows.length - 1] !== id;
}
