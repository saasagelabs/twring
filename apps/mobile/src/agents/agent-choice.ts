import { normalizePairingCode } from '@twring/contracts';
import { z } from 'zod';

import chatgpt from '../../assets/images/agents/chatgpt.png';
import claudeCode from '../../assets/images/agents/claude-code.webp';
import codex from '../../assets/images/agents/codex.webp';
import hermes from '../../assets/images/agents/hermes.webp';

/** What a person can pick on "Which agent do you use?"; the server counts the same words. */
export const agentKeySchema = z.enum(['claude-code', 'codex', 'hermes', 'ai-app', 'other']);
export type AgentKey = z.infer<typeof agentKeySchema>;

export interface AgentChoice {
  key: AgentKey;
  /** The name on the picker. */
  label: string;
  /** A second line on the picker. */
  detail?: string;
  /** The agent's own logo, from the site's files; never redrawn. */
  logo?: number;
  /** The title of its card on Home while it is not connected yet. */
  finish: string;
  /**
   * Agents that set themselves up from the one line: where to type it, and the id the computer
   * reports the agent under. Whether the line is used is the server's word (`go_agents`).
   */
  line?: { where: string; localAgent: string };
}

/** Everything the app knows about one kind of agent, in one place. */
export const AGENT_CHOICES: readonly AgentChoice[] = [
  {
    key: 'claude-code',
    label: 'Claude Code',
    logo: claudeCode,
    finish: 'Finish Claude Code',
    line: { where: 'On your computer, open Claude Code and type:', localAgent: 'claude-code' },
  },
  {
    key: 'codex',
    label: 'Codex',
    logo: codex,
    finish: 'Finish Codex',
    line: { where: 'On your computer, open Codex and type:', localAgent: 'codex' },
  },
  {
    key: 'hermes',
    label: 'Hermes',
    logo: hermes,
    finish: 'Finish Hermes',
    line: { where: 'In the chat you use with Hermes, type:', localAgent: 'hermes' },
  },
  {
    key: 'ai-app',
    label: 'ChatGPT or Claude app',
    detail: 'It can ring and message you',
    logo: chatgpt,
    finish: 'Finish connecting your AI app',
  },
  { key: 'other', label: 'Another agent', finish: 'Finish connecting your agent' },
];

export function agentChoice(key: AgentKey): AgentChoice {
  return AGENT_CHOICES.find((choice) => choice.key === key)!;
}

/** The choice named in a link or a saved file; undefined for anything else. */
export function readAgentKey(value: unknown): AgentKey | undefined {
  const parsed = agentKeySchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** The choice for an agent a computer reported, to show its logo. */
export function choiceForLocalAgent(localAgent: string | undefined): AgentChoice | undefined {
  return localAgent === undefined
    ? undefined
    : AGENT_CHOICES.find((choice) => choice.line?.localAgent === localAgent);
}

export const PICKER_COPY = {
  title: 'Which agent do you use?',
  none: "I don't have an agent yet",
  noneCalls: 'Calls the Twring guide',
  noneUrl: 'https://twring.com/agents/',
  noneFailed: "Couldn't open the page. Visit twring.com/agents in your browser.",
} as const;

export const WHERE_COPY = {
  title: 'Where does it run?',
  computer: 'On my computer or server',
  online: 'It has a web address',
} as const;

export const LINE_COPY = {
  title: 'Type this to it',
  start: 'Set up Twring: read',
  loading: 'Getting your line',
  email: 'Email it to me',
  emailAgain: 'Email it to me again',
  emailing: 'Sending…',
  copy: 'Copy',
  copied: 'Copied',
  share: 'Share',
  help: "It's not working",
  expired: 'This line stopped working.',
  again: 'Make a new line',
} as const;

export const FINISH_COPY = {
  line: 'One line left to type',
  step: 'One step left',
  continue: 'Continue',
  another: 'Use another agent',
  guide: 'Not sure? Call and ask how to connect your agent.',
} as const;

/** The parts of a pairing answer the one line is made from. */
export interface LineOffer {
  code: string;
  go_url?: string | undefined;
  go_agents?: readonly string[] | undefined;
}

/** Only what a host, a port and plain path parts need: nothing a shell or an agent could misread. */
const GO_URL =
  /^https:\/\/([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?(?:\/[A-Za-z0-9._~-]+)*\/go\/)([A-Z0-9-]{9})$/;
const GO_URL_MAX = 200;

/** The short address without `https://`, or undefined unless it is safe and carries this code. */
export function goAddress(goUrl: string | undefined, code: string): string | undefined {
  if (goUrl === undefined || goUrl.length > GO_URL_MAX) return undefined;
  const match = GO_URL.exec(goUrl);
  if (match === null || match[2] !== normalizePairingCode(code)) return undefined;
  return `${match[1]}${match[2]}`;
}

/** The address to type for this agent, or undefined when it gets the long message instead. */
export function shortAddress(
  offer: LineOffer | undefined,
  choice: AgentChoice | undefined,
): string | undefined {
  if (offer === undefined || choice?.line === undefined) return undefined;
  if (offer.go_agents?.includes(choice.key) !== true) return undefined;
  return goAddress(offer.go_url, offer.code);
}

/** The whole line, as copied and shared. */
export function agentLine(address: string): string {
  return `${LINE_COPY.start} ${address}`;
}

/** The address in two halves, so large text breaks before the code and never inside it. */
export function splitAddress(address: string): [string, string] {
  const at = address.lastIndexOf('/') + 1;
  return [address.slice(0, at), address.slice(at)];
}

/** The line for a screen reader: the code letter by letter. */
export function spokenLine(address: string): string {
  const [start, code] = splitAddress(address);
  const letters = [...code].map((char) => (char === '-' ? 'dash' : char)).join(', ');
  return `${LINE_COPY.start} ${start} ${letters}`;
}
