import type { ApprovalAction } from '@twring/contracts';

import type { ApprovalFacts } from './approval-describer';
import { approvalFactSentences } from './approval-fact-lines';
import { echoWords } from './echo';
import { LINES, PHONE_ONLY_APPROVALS, SPOKEN_APPROVAL_WORDS, type LineLanguage } from './lines';

export const APPROVAL_TIMEOUT_MS = 120_000;
export const MAX_APPROVAL_WORDS = 4;
export const UNKNOWN_AGENT_NAME = 'Your agent';
export const APPROVAL_TIMEOUT_LINE = LINES.en.approvalTimeout;
export const APPROVAL_DENIED_LINE = LINES.en.approvalDenied;
export const APPROVAL_PHRASES: Record<ApprovalAction, string> = {
  edit_files: 'change files',
  delete_files: 'delete files',
  run_command: 'run a command',
  read_files: 'read files',
  fetch_web: 'open a web page',
  other: 'do something that needs your OK',
};
export function approvalPrompt(
  agentName: string,
  action: ApprovalAction,
  language: LineLanguage = 'en',
): string {
  return LINES[language].approvalPrompt(agentName, action);
}
/**
 * For an approval that only the phone answers (ADR-069), once Twring's lines are English again: the
 * English lines would invite a spoken answer that does not count.
 */
export function approvalPhonePrompt(agentName: string, action: ApprovalAction): string {
  return `${agentName} wants to ${APPROVAL_PHRASES[action]}. Please answer on your phone.`;
}

/**
 * Where a question's last sentence, how to answer, begins: a caller who heard up to here knows what
 * is asked. Every language's question ends with that sentence. All of it when there is only one.
 */
export function approvalQuestionEnd(prompt: string): number {
  const before = Math.max(
    ...['.', '।', '。'].map((end) => prompt.lastIndexOf(end, prompt.length - 2)),
  );
  return before === -1 ? prompt.length : before + 1;
}
/** `prompt` with `facts` said before its last sentence, so a yes counts only after them. */
export function withApprovalFacts(
  prompt: string,
  facts: ApprovalFacts,
  language: LineLanguage,
): string {
  const sentences = approvalFactSentences(facts, language);
  if (sentences.length === 0) return prompt;
  const end = approvalQuestionEnd(prompt);
  const space = language === 'ja' ? '' : ' ';
  return [prompt.slice(0, end), ...sentences].join(space) + prompt.slice(end);
}
const YES = [
  'yes',
  'yeah',
  'yep',
  'yup',
  'allow',
  'approve',
  'approved',
  'go ahead',
  'do it',
  'ok',
  'okay',
  'sure',
  'fine',
];
const NO = ['no', 'nope', 'deny', "don't", 'do not', 'dont', 'not now', 'never'];
/** Words allowed around a yes or no without changing it ("yes please", "no thanks"). */
const FILLERS = ['please', 'just', 'hey', 'thanks', 'thank you'];

/** Shown when the agent's own title is empty once cleaned. */
const FALLBACK_TITLES: Record<ApprovalAction, string> = {
  edit_files: 'Change files',
  delete_files: 'Delete files',
  run_command: 'Run a command',
  read_files: 'Read files',
  fetch_web: 'Open a web page',
  other: 'Approve an action',
};

/**
 * Controls, bidi overrides, invisible characters, and lone surrogates: on the phone card they could
 * disguise what the agent asks for (a right-to-left override reverses a file name).
 */
const UNSAFE_TEXT =
  // eslint-disable-next-line no-control-regex, no-misleading-character-class -- strips controls and invisible Unicode from agent text
  /[\x00-\x1f\x7f-\x9f\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufeff]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Agent text for the phone card, whatever adapter it came from. */
export function cleanApprovalText(text: string): string {
  return text.replace(UNSAFE_TEXT, ' ').replace(/\s+/g, ' ').trim();
}

/** The agent's title, cleaned; a fixed one for the action when nothing is left. */
export function approvalTitle(title: string, action: ApprovalAction): string {
  return cleanApprovalText(title) || FALLBACK_TITLES[action];
}

const byLength = (phrases: string[]) => phrases.map(echoWords).sort((a, b) => b.length - a.length);

/** Yes and no patterns for a language: English always counts ("okay" works in any call). */
interface DecisionPatterns {
  yes: string[][];
  no: string[][];
  fillers: string[][];
}
const DECISION_PATTERNS = new Map<LineLanguage, DecisionPatterns>();
function decisionPatterns(language: LineLanguage): DecisionPatterns {
  let patterns = DECISION_PATTERNS.get(language);
  if (patterns === undefined) {
    const extra = SPOKEN_APPROVAL_WORDS[language];
    patterns = {
      yes: byLength([...YES, ...(extra?.yes ?? [])]),
      no: byLength([...NO, ...(extra?.no ?? [])]),
      fillers: byLength([...FILLERS, ...(extra?.fillers ?? [])]),
    };
    DECISION_PATTERNS.set(language, patterns);
  }
  return patterns;
}
export function approvalVoiceDecision(
  text: string,
  agentName?: string,
  language: LineLanguage = 'en',
): 'approve' | 'deny' | undefined {
  // Answered on the phone only (ADR-059): no spoken words decide, not even English ones.
  if (PHONE_ONLY_APPROVALS.has(language)) return undefined;
  const words = echoWords(text);
  if (words.length === 0 || words.length > MAX_APPROVAL_WORDS) return undefined;
  const names = new Set(echoWords(agentName ?? ''));
  const rest = words.filter((word) => !names.has(word));
  const decision = decisionPatterns(language);
  /** `rest` is one or more of `patterns`, with fillers allowed around them. */
  const matches = (patterns: string[][]) => {
    const at = (pattern: string[], index: number) =>
      pattern.every((word, offset) => rest[index + offset] === word);
    let index = 0;
    let found = false;
    while (index < rest.length) {
      const pattern = patterns.find((part) => at(part, index));
      if (pattern !== undefined) found = true;
      const step = pattern ?? decision.fillers.find((part) => at(part, index));
      if (step === undefined) return false;
      index += step.length;
    }
    return found;
  };
  const { yes, no } = decision;
  if (matches(yes)) return 'approve';
  if (matches(no)) return 'deny';
  return undefined;
}
