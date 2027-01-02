import {
  choiceAnswerText,
  choiceQuestionText,
  type AgentCommand,
  type ThreadMessage,
} from '@twring/contracts';

/** A question with fixed answers (ADR-074). */
export type ChoiceMessage = Extract<ThreadMessage, { kind: 'choice' }>;

export const CHOICE_EXPIRED = 'This question has ended. You can still type your answer.';
/** Answered somewhere else: the agent says so, not with what. */
export const CHOICE_ANSWERED = 'Answered.';
export const CHOICE_CLOSED = 'This question was closed without an answer.';

/**
 * How the question ended; undefined while it can be answered. Only the server ends it: a phone whose
 * clock runs ahead must not close a question the agent still waits for.
 */
export function choiceOutcome(message: ChoiceMessage): string | undefined {
  switch (message.status) {
    case 'answered':
      return message.answer
        ? `You answered: ${choiceAnswerText(message, message.answer)}`
        : CHOICE_ANSWERED;
    case 'expired':
      return CHOICE_EXPIRED;
    case 'cancelled':
      return CHOICE_CLOSED;
    case 'pending':
      return undefined;
  }
}

/** The whole question and its answer as text, for search. */
export function choiceText(message: ChoiceMessage): string {
  const answer = message.answer ? `\n\n${choiceAnswerText(message, message.answer)}` : '';
  return `${choiceQuestionText(message)}${answer}`;
}

const NO_COMMANDS: readonly AgentCommand[] = [];

/** The commands to offer for this draft: only while it is a slash and the start of one name. */
export function matchingCommands(
  commands: readonly AgentCommand[],
  draft: string,
): readonly AgentCommand[] {
  const typed = /^\/([a-z0-9_]*)$/i.exec(draft)?.[1]?.toLowerCase();
  if (typed === undefined) return NO_COMMANDS;
  const found = commands.filter((command) => command.name.startsWith(typed));
  // Typed in full: there is nothing left to offer, and Send is next.
  return found.length === 1 && found[0].name === typed ? NO_COMMANDS : found;
}
