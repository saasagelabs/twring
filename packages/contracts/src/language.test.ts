import { describe, expect, it } from 'vitest';
import { voiceSchema } from './agents';
import {
  isTrialLanguage,
  languageSettingsSchema,
  SPEAKER_LANGUAGES,
  speakerLanguageSchema,
  TRIAL_LANGUAGES,
} from './language';

describe('speakerLanguageSchema', () => {
  it('accepts the ten languages', () => {
    expect(SPEAKER_LANGUAGES).toHaveLength(10);
    for (const code of SPEAKER_LANGUAGES) expect(speakerLanguageSchema.parse(code)).toBe(code);
  });
  it('accepts the trial languages, kept apart from the ten', () => {
    expect(TRIAL_LANGUAGES).toEqual(['id', 'ta']);
    expect(speakerLanguageSchema.parse('id')).toBe('id');
    expect(SPEAKER_LANGUAGES).not.toContain('id');
    expect(isTrialLanguage('id')).toBe(true);
    expect(isTrialLanguage('en')).toBe(false);
  });
  it('rejects unknown codes', () => {
    for (const bad of ['te', 'EN', 'en-US', '', 1, null])
      expect(speakerLanguageSchema.safeParse(bad).success).toBe(false);
  });
});

describe('languageSettingsSchema', () => {
  it('parses a language', () => {
    expect(languageSettingsSchema.parse({ language: 'hi' })).toEqual({ language: 'hi' });
  });
  it('rejects a missing or unknown language', () => {
    expect(languageSettingsSchema.safeParse({}).success).toBe(false);
    expect(languageSettingsSchema.safeParse({ language: 'xx' }).success).toBe(false);
  });
  it('says what a call switches to by itself, and reads it tolerantly', () => {
    const settings = { language: 'en', switches_to: ['ta', 'hi'] };
    expect(languageSettingsSchema.parse(settings)).toEqual(settings);
    expect(languageSettingsSchema.parse({ ...settings, switches_to: ['ta', 'te'] })).toEqual({
      language: 'en',
      switches_to: ['ta'],
    });
    expect(languageSettingsSchema.parse({ language: 'en', switches_to: 1 })).toEqual({
      language: 'en',
    });
  });

  it('reads trial_languages tolerantly: unknown or open codes dropped, junk ignored', () => {
    expect(
      languageSettingsSchema.parse({ language: 'en', trial_languages: ['id', 'te', 'hi'] }),
    ).toEqual({ language: 'en', trial_languages: ['id'] });
    expect(languageSettingsSchema.parse({ language: 'en', trial_languages: 'id' })).toEqual({
      language: 'en',
    });
    expect(languageSettingsSchema.parse({ language: 'id' })).toEqual({ language: 'id' });
  });
});

describe('voiceSchema languages', () => {
  it('is optional (an older server sends none)', () => {
    expect(voiceSchema.parse({ id: 'flux-haley-en', label: 'Thalia' }).languages).toBeUndefined();
  });
  it('keeps known languages and drops unknown ones (ADR-059)', () => {
    expect(
      voiceSchema.parse({ id: 'flux-haley-en', label: 'T', languages: ['en', 'hi'] }).languages,
    ).toEqual(['en', 'hi']);
    expect(
      voiceSchema.parse({ id: 'flux-haley-en', label: 'T', languages: ['en', 'te', 'id'] })
        .languages,
    ).toEqual(['en', 'id']);
  });
  it('reads a voice whose codes are all unknown as speaking none, not English', () => {
    expect(
      voiceSchema.parse({ id: 'flux-haley-en', label: 'T', languages: ['te', 'zz'] }).languages,
    ).toEqual([]);
  });
});
