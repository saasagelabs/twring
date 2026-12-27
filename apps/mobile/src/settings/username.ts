import { normalizeUsername, type IdentityResponse } from '@twring/contracts';

import { phoneTime } from '../threads/tasks';

/** What the server said about one name. `unknown`: it could not be asked. */
export interface UsernameAnswer {
  name: string;
  status: 'available' | 'taken' | 'invalid' | 'unknown';
  suggestions?: string[];
}

export interface UsernameLine {
  text: string;
  tone: 'plain' | 'good' | 'bad';
  suggestions: string[];
  /** Save would be refused, or would change nothing. */
  blocked: boolean;
}

export const USERNAME_RULE = 'Use 3 to 30 letters, numbers, dots or underscores.';

/** The line under the field: about the name as typed now, never about an earlier one. */
export function usernameLine(
  typed: string,
  mine: string | null,
  answer: UsernameAnswer | undefined,
): UsernameLine {
  const line = (
    text: string,
    tone: UsernameLine['tone'],
    blocked: boolean,
    suggestions: string[] = [],
  ): UsernameLine => ({ text, tone, blocked, suggestions });
  const name = normalizeUsername(typed);
  if (name === undefined) return line(USERNAME_RULE, 'plain', true);
  if (name === mine) return line('This is your username.', 'plain', true);
  // Save stays open while the check runs or fails: the server decides either way.
  if (answer?.name !== name) return line('Checking…', 'plain', false);
  switch (answer.status) {
    case 'available':
      return line('That name is free.', 'good', false);
    case 'invalid':
      return line(USERNAME_RULE, 'plain', true);
    case 'unknown':
      return line("Couldn't check this name. You can still try to save it.", 'plain', false);
    case 'taken': {
      const suggestions = answer.suggestions ?? [];
      return line(
        suggestions.length > 0
          ? 'That name is taken. Try one of these.'
          : 'That name is taken. Try another.',
        'bad',
        true,
        suggestions,
      );
    }
  }
}

/** When the name can change, said before the person saves one. */
export function changeRule(identity: IdentityResponse, now: Date): string {
  if (identity.username_change_at !== null)
    return `You can change it again on ${phoneTime(identity.username_change_at, now)}.`;
  if (identity.username_correction_until !== null)
    return `You can correct it once, until ${phoneTime(identity.username_correction_until, now)}. After that you can change it once every 30 days.`;
  return identity.username === null
    ? 'You can fix it once within 24 hours, then change it once every 30 days.'
    : 'You can change it once every 30 days.';
}
