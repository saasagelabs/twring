import { z } from 'zod';

/**
 * A question with fixed answers (ADR-074): the agent asks it during a typed turn, the person taps
 * an answer in the chat. The phone app, the server and the computer each say they know this, or the
 * agent asks in plain text as before.
 */
export const CHOICES_FEATURE = 'choices';
export const MAX_CHOICE_QUESTION_CHARS = 500;
export const MIN_CHOICE_OPTIONS = 2;
export const MAX_CHOICE_OPTIONS = 10;
export const MAX_CHOICE_LABEL_CHARS = 80;
/** Longest answer in the person's own words, typed on the card. */
export const MAX_CHOICE_OTHER_CHARS = 500;
/** The same, typed in the message box: as long as any message (`MAX_USER_MESSAGE_CHARS`). */
export const MAX_CHOICE_TYPED_CHARS = 4_000;
/** Shortest and longest wait an agent may state for a question, in seconds. */
export const MIN_CHOICE_EXPIRES_IN_S = 10;
export const MAX_CHOICE_EXPIRES_IN_S = 1_800;
/** How long a question waits when the agent does not say. */
export const DEFAULT_CHOICE_EXPIRES_IN_S = 600;

// Lengths are counted as the phone counts them; zod's own `.max` counts an emoji once.
const words = (max: number) =>
  z
    .string()
    .refine((text) => text.length <= max, { message: 'too long' })
    .refine((text) => /\S/.test(text), { message: 'empty' });

export const choiceQuestionSchema = words(MAX_CHOICE_QUESTION_CHARS);
export const choiceOptionSchema = z.object({
  id: z.string().regex(/^[a-z0-9_]{1,32}$/),
  // One line: the label is a button.
  label: words(MAX_CHOICE_LABEL_CHARS).refine((text) => !/\p{Cc}/u.test(text), {
    message: 'control characters',
  }),
});
export type ChoiceOption = z.infer<typeof choiceOptionSchema>;

const distinct = (values: readonly string[]) => new Set(values).size === values.length;
export const choiceOptionsSchema = z
  .array(choiceOptionSchema)
  .min(MIN_CHOICE_OPTIONS)
  .max(MAX_CHOICE_OPTIONS)
  .refine((options) => distinct(options.map((option) => option.id)), {
    message: 'option ids must be distinct',
  })
  .refine((options) => distinct(options.map((option) => option.label)), {
    message: 'option labels must be distinct',
  });

const choiceOtherSchema = z
  .string()
  .trim()
  .min(1)
  .refine((text) => text.length <= MAX_CHOICE_TYPED_CHARS, { message: 'too long' })
  // eslint-disable-next-line no-control-regex -- reject control characters except newline and tab
  .refine((text) => !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text), { message: 'control characters' });

/** Options the person picked, or their own words; never both. */
export const choiceAnswerSchema = z
  .object({
    option_ids: z
      .array(z.string().regex(/^[a-z0-9_]{1,32}$/))
      .max(MAX_CHOICE_OPTIONS)
      .refine(distinct, { message: 'option ids must be distinct' }),
    other: choiceOtherSchema.optional(),
  })
  .strict()
  .refine((answer) => answer.option_ids.length > 0 !== (answer.other !== undefined), {
    message: 'exactly one of option_ids or other',
  });
export type ChoiceAnswer = z.infer<typeof choiceAnswerSchema>;
/** `POST /v1/agents/:agentId/choices/:messageId`: an answer given on the card. */
export const choiceAnswerRequestSchema = choiceAnswerSchema.refine(
  (answer) => (answer.other?.length ?? 0) <= MAX_CHOICE_OTHER_CHARS,
  { message: 'too long' },
);

/** What an answer is checked against. */
export interface ChoiceQuestion {
  question: string;
  options: readonly ChoiceOption[];
  multiple?: boolean | undefined;
  other?: boolean | undefined;
}

/** Whether `answer` is one this question takes: known options, one unless it says `multiple`. */
export function choiceTakes(question: ChoiceQuestion, answer: ChoiceAnswer): boolean {
  if (answer.other !== undefined) return question.other === true;
  if (question.multiple !== true && answer.option_ids.length !== 1) return false;
  return answer.option_ids.every((id) => question.options.some((option) => option.id === id));
}

/**
 * A message typed while the question waits, read as its answer: a label, a number from the list,
 * several of them for `multiple`, or any other words when the question takes them. Undefined when it
 * cannot be an answer.
 */
export function typedChoiceAnswer(
  question: ChoiceQuestion,
  typed: string,
): ChoiceAnswer | undefined {
  const same = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();
  // "20" may mean the label "20" or a twentieth line: with a number among the labels, only labels.
  const numbered = !question.options.some((option) => /^\d+$/.test(option.label.trim()));
  const find = (part: string): string | undefined => {
    const label = question.options.find((option) => same(option.label) === same(part));
    if (label) return label.id;
    const number = numbered ? /^#?(\d{1,2})[.)]?$/.exec(part.trim()) : null;
    return number ? question.options[Number(number[1]) - 1]?.id : undefined;
  };
  const one = find(typed);
  if (one !== undefined) return { option_ids: [one] };
  if (question.multiple === true) {
    const parts = /^[\d\s]+$/.test(typed) ? typed.trim().split(/\s+/) : typed.split(',');
    const found = parts.filter((part) => part.trim() !== '').map(find);
    if (found.length > 0 && found.every((id) => id !== undefined))
      return { option_ids: [...new Set(found)] };
  }
  if (question.other !== true) return undefined;
  const other = choiceOtherSchema.safeParse(typed);
  return other.success ? { option_ids: [], other: other.data } : undefined;
}

/** The answer in words, for a card, an export or an app that has no cards. */
export function choiceAnswerText(question: ChoiceQuestion, answer: ChoiceAnswer): string {
  if (answer.other !== undefined) return answer.other;
  return question.options
    .filter((option) => answer.option_ids.includes(option.id))
    .map((option) => option.label)
    .join(', ');
}

/** The question as plain text: its words, then its answers as a numbered list. */
export function choiceQuestionText(question: ChoiceQuestion): string {
  const list = question.options.map((option, index) => `${index + 1}. ${option.label}`);
  return [question.question, '', ...list].join('\n');
}
