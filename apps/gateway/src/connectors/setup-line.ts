import { goCommand } from '../pages/go-page';

/**
 * What a person gives their agent so it links its computer: one short line (ADR-082) or the long
 * message (ADR-027). Built here from fixed text for the emails; no client ever sends the words.
 */

/** The page behind the short line. */
export const goUrl = (base: string, code: string): string => `${base}/go/${code}`;

/** The one line to type. The wording is the tested one: change it only with a new test. */
export const shortSetupLine = (url: string): string =>
  `Set up Twring: read ${url.replace(/^https:\/\//, '')}`;

/** The same text as the app's `agentSetupMessage` (apps/mobile/src/agents/agent-message.ts). */
export function longSetupMessage(code: string, server: string): string {
  return [
    'Please connect yourself to my Twring app so I can talk to you by voice. On the machine you run on, run this, then tell me the last line it prints:',
    '',
    goCommand(code, server),
    '',
    "It needs Node.js 20 or newer; install it first if it's missing. On Windows PowerShell, use curl.exe instead of curl and run the two parts one after the other. The code works for 10 minutes.",
    '',
    `Then read the Twring skill: how to talk on my calls, and to write down anything I ask for on a call so it gets done. Setup adds it for Claude Code, Codex and Hermes; any other agent can download it, unpack it into its skills folder and read SKILL.md: ${server}/downloads/twring-skill.tar.gz`,
  ].join('\n');
}
