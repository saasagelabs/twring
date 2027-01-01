import { z } from 'zod';

/**
 * The language a person speaks (ADR-036). One per person: Twring hears them and speaks the agent's
 * replies in it. These are the languages Deepgram `flux-general-multi` hears; English stays on the
 * English model.
 */
export const SPEAKER_LANGUAGES = [
  'en',
  'es',
  'fr',
  'de',
  'hi',
  'ru',
  'pt',
  'ja',
  'it',
  'nl',
] as const;
/**
 * Trial languages (ADR-059): offered only by a server with the trial switched on
 * (`TRIAL_LANGUAGES`), and sent in a response only to a person who already speaks one, since
 * apps before the trial reject any code outside SPEAKER_LANGUAGES.
 *
 * A call can also switch to Tamil by itself (ADR-069), whether or not the server offers it here;
 * that is never stored and never sent in a response of the API.
 */
export const TRIAL_LANGUAGES = ['id', 'ta'] as const;
export const speakerLanguageSchema = z.enum([...SPEAKER_LANGUAGES, ...TRIAL_LANGUAGES]);
export type SpeakerLanguage = z.infer<typeof speakerLanguageSchema>;
export type TrialLanguage = (typeof TRIAL_LANGUAGES)[number];

/** The languages a call can switch to by itself (ADR-069): each is written in letters of its own. */
export const SWITCH_LANGUAGES = ['ta', 'hi', 'ru'] as const satisfies readonly SpeakerLanguage[];
export type SwitchLanguage = (typeof SWITCH_LANGUAGES)[number];

/** True for a trial language (ADR-059). */
export function isTrialLanguage(language: string): language is TrialLanguage {
  return (TRIAL_LANGUAGES as readonly string[]).includes(language);
}

/**
 * A list of language codes read tolerantly: a code this app does not know is dropped, never an
 * error, so a language added later cannot break the parse.
 */
export const knownLanguagesSchema = z.array(z.string()).transform((codes) =>
  codes.flatMap((code) => {
    const parsed = speakerLanguageSchema.safeParse(code);
    return parsed.success ? [parsed.data] : [];
  }),
);

/** `GET` / `PUT /v1/me/language`. */
export const languageSettingsSchema = z.object({
  language: speakerLanguageSchema,
  /** The trial languages this server offers (ADR-059); absent when it offers none. */
  trial_languages: knownLanguagesSchema
    .transform((codes) => codes.filter(isTrialLanguage))
    .optional()
    .catch(undefined),
  /**
   * What a call in English switches to by itself when the caller speaks it (ADR-069); absent when it
   * switches to nothing.
   */
  switches_to: knownLanguagesSchema.optional().catch(undefined),
});
export type LanguageSettings = z.infer<typeof languageSettingsSchema>;
