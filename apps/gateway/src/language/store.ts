import {
  isTrialLanguage,
  speakerLanguageSchema,
  type SpeakerLanguage,
  type TrialLanguage,
} from '@twring/contracts';
import { z } from 'zod';

import type { Collection } from '../store/collection';

/**
 * The language each person speaks (ADR-036), one row per person. The stored code is read loosely
 * so one bad row never breaks the file: anything that is not a known language reads as English.
 * So does a trial language (ADR-059) while this server does not offer it: this is the one place
 * that decides, so no response, call or voice note sees it.
 */
export const languageRecordSchema = z.object({
  user_id: z.string().min(1),
  language: z.string(),
});
export type LanguageRecord = z.infer<typeof languageRecordSchema>;

export const DEFAULT_LANGUAGE: SpeakerLanguage = 'en';

export class LanguageRepository {
  constructor(
    private readonly rows: Collection<LanguageRecord>,
    /** TRIAL_LANGUAGES: the trial languages this server offers (ADR-059). */
    readonly trialLanguages: readonly TrialLanguage[] = [],
  ) {}

  /** Whether a person may choose this language here: the open ones, and the trials on offer. */
  offers(language: SpeakerLanguage): boolean {
    return !isTrialLanguage(language) || this.trialLanguages.includes(language);
  }

  async get(userId: string): Promise<SpeakerLanguage> {
    const row = (await this.rows.read()).find((r) => r.user_id === userId);
    const parsed = speakerLanguageSchema.safeParse(row?.language);
    return parsed.success && this.offers(parsed.data) ? parsed.data : DEFAULT_LANGUAGE;
  }

  /**
   * Whether calls may listen for another language (ADR-068): nobody chose one, or English is chosen.
   * Any other choice is kept to, a trial no longer offered included.
   */
  async mayDetect(userId: string): Promise<boolean> {
    const row = (await this.rows.read()).find((r) => r.user_id === userId);
    return row === undefined || row.language === DEFAULT_LANGUAGE;
  }

  put(userId: string, language: SpeakerLanguage): Promise<SpeakerLanguage> {
    return this.rows.update((items) => ({
      items: [...items.filter((r) => r.user_id !== userId), { user_id: userId, language }],
      result: language,
    }));
  }

  deleteAllForUser(userId: string): Promise<number> {
    return this.rows.update((items) => {
      const kept = items.filter((row) => row.user_id !== userId);
      return { items: kept, result: items.length - kept.length };
    });
  }
}
