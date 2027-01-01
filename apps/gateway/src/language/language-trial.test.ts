import {
  errorResponseSchema,
  languageSettingsSchema,
  updateAgentRequestSchema,
  voiceIdSchema,
  voiceListResponseSchema,
  type SpeakerLanguage,
  type TrialLanguage,
} from '@twring/contracts';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createTtsRouter } from '../agents/tts-router';
import { sampleText } from '../agents/voice-samples';
import {
  CARTESIA_DEFAULT_VOICE_ID,
  CARTESIA_VOICES,
  INDONESIAN_DEFAULT_VOICE_ID,
  isAllowedVoice,
  isIndonesianVoice,
  voiceList,
} from '../agents/voices';
import { approvalVoiceDecision } from '../conversation/approvals';
import { LINES } from '../conversation/lines';
import { MemoryCollection } from '../store/collection';

import { registerLanguageRoutes } from './routes';
import { LanguageRepository, type LanguageRecord } from './store';

/**
 * Frozen copies of the shapes installed apps parse (before ADR-059): never edit these, they are
 * what an old app on the phone still runs.
 */
const OLD_LANGUAGES = ['en', 'es', 'fr', 'de', 'hi', 'ru', 'pt', 'ja', 'it', 'nl'] as const;
const oldLanguageSchema = z.enum(OLD_LANGUAGES);
const oldLanguageSettingsSchema = z.object({ language: oldLanguageSchema });
const oldVoiceListSchema = z.object({
  voices: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      sample: z.url().optional(),
      languages: z.array(oldLanguageSchema).optional(),
    }),
  ),
  default_voice_id: z.string(),
});

async function stored(language: string, trial: readonly TrialLanguage[] = []) {
  const rows = new MemoryCollection<LanguageRecord>();
  await rows.update(() => ({ items: [{ user_id: 'alice', language }], result: 0 }));
  return new LanguageRepository(rows, trial);
}

async function app(trial: readonly TrialLanguage[], switchesTo?: readonly SpeakerLanguage[]) {
  const store = new LanguageRepository(new MemoryCollection(), trial);
  const server = Fastify();
  registerLanguageRoutes(server, {
    store,
    writeRatePerMinute: 100,
    ...(switchesTo && { switchesTo }),
    userFor: (request) => String(request.headers['x-user']),
  });
  await server.ready();
  const get = (user = 'alice') =>
    server.inject({ method: 'GET', url: '/v1/me/language', headers: { 'x-user': user } });
  const put = (payload: Record<string, unknown>, user = 'alice') =>
    server.inject({ method: 'PUT', url: '/v1/me/language', headers: { 'x-user': user }, payload });
  return { store, get, put };
}

describe('Indonesian trial: language store and routes (ADR-059)', () => {
  it('reads a stored id as English while the trial is off, and as id while it is on', async () => {
    expect(await (await stored('id')).get('alice')).toBe('en');
    expect(await (await stored('id', ['id'])).get('alice')).toBe('id');
  });

  it('trial off: PUT id is a 400 like any unknown language; GET is exactly as before', async () => {
    const { get, put } = await app([]);
    const refused = await put({ language: 'id' });
    expect(refused.statusCode).toBe(400);
    expect(errorResponseSchema.parse(refused.json()).error.code).toBe('bad_request');
    const unknown = await put({ language: 'ta' });
    expect(errorResponseSchema.parse(refused.json()).error.message).toBe(
      errorResponseSchema.parse(unknown.json()).error.message,
    );
    expect((await get()).json()).toEqual({ language: 'en' });
    expect((await put({ language: 'hi' })).json()).toEqual({ language: 'hi' });
  });

  it('trial on: PUT id works and both answers carry trial_languages', async () => {
    const { get, put } = await app(['id']);
    expect((await get()).json()).toEqual({ language: 'en', trial_languages: ['id'] });
    const saved = await put({ language: 'id' });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ language: 'id', trial_languages: ['id'] });
    expect((await get()).json()).toEqual({ language: 'id', trial_languages: ['id'] });
  });

  it('says what calls switch to by themselves, when they do (ADR-069)', async () => {
    const { get, put } = await app([], ['ta', 'hi']);
    const switches = { switches_to: ['ta', 'hi'] };
    expect((await get()).json()).toEqual({ language: 'en', ...switches });
    expect((await put({ language: 'fr' })).json()).toEqual({ language: 'fr', ...switches });
    expect((await (await app([], [])).get()).json()).toEqual({ language: 'en' });
  });

  it('never stores trial_languages from a PUT body', async () => {
    const { store, put } = await app([]);
    const response = await put({ language: 'fr', trial_languages: ['id'] });
    expect(response.json()).toEqual({ language: 'fr' });
    expect(store.trialLanguages).toEqual([]);
  });

  it('an old app parses every answer to a person not on id, trial on or off', async () => {
    for (const trial of [[], ['id']] as const) {
      const { get, put } = await app(trial);
      expect(oldLanguageSettingsSchema.safeParse((await get()).json()).success).toBe(true);
      const saved: unknown = (await put({ language: 'es' })).json();
      expect(oldLanguageSettingsSchema.safeParse(saved).success).toBe(true);
      expect(languageSettingsSchema.parse(saved).language).toBe('es');
    }
  });
});

describe('Indonesian trial: voices (ADR-059)', () => {
  const listFor = (language?: 'id' | 'hi') =>
    voiceList({ cartesia: true, xai: true, ...(language && { language }) });

  it('lists exactly the same voices as before for everyone not on id', () => {
    expect(listFor('hi')).toEqual(listFor());
    expect(listFor().voices.some((voice) => voice.languages?.includes('id'))).toBe(false);
    expect(listFor().voices.some((voice) => isIndonesianVoice(voice.id))).toBe(false);
  });

  it('an old app parses the voice list of anyone not on id', () => {
    for (const options of [{ cartesia: true, xai: true }, { cartesia: false }, { cartesia: true }])
      expect(oldVoiceListSchema.safeParse(voiceList(options)).success).toBe(true);
    expect(oldVoiceListSchema.safeParse(listFor('hi')).success).toBe(true);
  });

  it('adds Siti and Galang for an Indonesian speaker; the rest stay as they were', () => {
    const list = listFor('id');
    const indonesian = list.voices.filter((v) => isIndonesianVoice(v.id));
    expect(indonesian).toEqual([
      { id: 'cartesia-siti-en', label: 'Siti · Indonesian', languages: ['id'] },
      { id: 'cartesia-galang-en', label: 'Galang · Indonesian', languages: ['id'] },
    ]);
    const before = listFor().voices;
    const rest = list.voices.filter((v) => !isIndonesianVoice(v.id));
    expect(rest.filter((v) => !v.id.startsWith('xai-'))).toEqual(
      before.filter((v) => !v.id.startsWith('xai-')),
    );
    for (const voice of rest.filter((v) => v.id.startsWith('xai-')))
      expect(voice.languages).toContain('id');
    expect(list.default_voice_id).toBe(listFor().default_voice_id);
  });

  it('gives every voice an id the app shows and the server saves', () => {
    const list = voiceList({ cartesia: true, xai: true, language: 'id' });
    expect(voiceListResponseSchema.parse(list).voices).toHaveLength(list.voices.length);
    // The app hides a voice whose id fails this, and a PATCH with it would be refused.
    for (const { id } of list.voices) {
      expect(voiceIdSchema.safeParse(id).success, id).toBe(true);
      expect(updateAgentRequestSchema.safeParse({ voice_id: id }).success, id).toBe(true);
    }
  });

  it('lists no Indonesian voice without Cartesia', () => {
    expect(
      voiceList({ cartesia: false, language: 'id' }).voices.some((v) => isIndonesianVoice(v.id)),
    ).toBe(false);
  });

  it('allows the Indonesian voices only while the trial is on', () => {
    expect(isAllowedVoice('cartesia-siti-en')).toBe(false);
    expect(isAllowedVoice('cartesia-galang-en', [])).toBe(false);
    expect(isAllowedVoice('cartesia-siti-en', ['id'])).toBe(true);
    expect(isAllowedVoice('cartesia-galang-en', ['id'])).toBe(true);
    expect(isAllowedVoice('flux-haley-en', ['id'])).toBe(true);
  });

  it('samples the Indonesian voices in Indonesian, every other voice as before', () => {
    expect(sampleText('Siti · Indonesian', 'cartesia-siti-en')).toBe(
      'Halo, saya Siti. Seperti inilah suara saya di panggilan Anda.',
    );
    expect(sampleText('Janvi · Indian', 'cartesia-janvi-en')).toBe(
      "Hi, I'm Janvi. This is how I'll sound on your calls.",
    );
  });
});

describe('Indonesian trial: TTS router (ADR-059)', () => {
  const SITI = 'b441c4fd-4910-4c55-ae56-f0291057e2cc';
  const GALANG = '04b567df-2923-4b0c-896b-4b7df0a07e1a';
  const DEFAULT = CARTESIA_VOICES.find((v) => v.id === CARTESIA_DEFAULT_VOICE_ID)!.voiceUuid;
  function router(withCartesia = true) {
    const made: string[] = [];
    const unused = (name: string) => ({ name, open: () => Promise.reject(new Error('unused')) });
    const r = createTtsRouter({
      deepgram: { apiKey: 'dg', ttsModel: 'flux-haley-en' },
      ...(withCartesia && { cartesia: { apiKey: 'ct', ttsModel: 'sonic-3.6' } }),
      createDeepgram: (o) => {
        made.push(`deepgram ${o.model}`);
        return unused('dg');
      },
      createCartesia: (o) => {
        made.push(`cartesia ${o.voice.voiceUuid} ${o.language ?? '-'}`);
        return unused('ct');
      },
      createXai: (o) => {
        made.push(`xai ${o.voice} ${o.language ?? '-'}`);
        return unused('xai');
      },
    });
    return { r, made };
  }

  it('speaks with Siti for an Indonesian speaker whose voice cannot speak it', () => {
    const { r, made } = router();
    r.forCall('flux-gemma-en', { language: 'id' });
    r.forCall('cartesia-archie-en', { language: 'id' });
    expect(made).toEqual([`cartesia ${SITI} id`, `cartesia ${SITI} id`]);
    expect(INDONESIAN_DEFAULT_VOICE_ID).toBe('cartesia-siti-en');
  });

  it('keeps Galang and Grok voices for an Indonesian speaker', () => {
    const { r, made } = router();
    r.forCall('cartesia-galang-en', { language: 'id' });
    r.forCall('xai-eve-en', { language: 'id', xai: { apiKey: 'x', source: 'own' } });
    expect(made).toEqual([`cartesia ${GALANG} id`, 'xai eve id']);
  });

  it('speaks Tamil with the default Cartesia voice, or the caller’s own Cartesia one (ADR-069)', () => {
    const { r, made } = router();
    const archie = CARTESIA_VOICES.find((v) => v.id === 'cartesia-archie-en')!.voiceUuid;
    r.forCall('flux-gemma-en', { language: 'ta' }, { noBackup: true });
    r.forCall('cartesia-archie-en', { language: 'ta' }, { noBackup: true });
    r.forCall('xai-eve-en', { language: 'ta', xai: { apiKey: 'x', source: 'own' } });
    expect(made).toEqual([
      `cartesia ${DEFAULT} ta`,
      `cartesia ${archie} ta`,
      `cartesia ${DEFAULT} ta`,
    ]);
  });

  it('never lets an Indonesian voice read another language: the default voice speaks', () => {
    const { r, made } = router();
    r.forCall('cartesia-siti-en');
    r.forCall('cartesia-galang-en', { language: 'hi' });
    expect(made).toEqual([`cartesia ${DEFAULT} -`, `cartesia ${DEFAULT} hi`]);
    expect(r.forCallVoice('cartesia-siti-en', { language: 'hi' })).toBeUndefined();
  });

  it('falls back to Deepgram without Cartesia, as for other voices', () => {
    const { r, made } = router(false);
    r.forCall('flux-gemma-en', { language: 'id' });
    r.forCall('cartesia-siti-en');
    expect(made).toEqual(['deepgram flux-gemma-en', 'deepgram flux-haley-en']);
  });

  it('samples an Indonesian voice in Indonesian', () => {
    const { r, made } = router();
    r.forSample('cartesia-siti-en');
    r.forSample('cartesia-janvi-en');
    expect(made).toEqual([`cartesia ${SITI} id`, `cartesia ${DEFAULT} -`]);
  });
});

describe('Indonesian trial: Twring lines and approvals (ADR-059)', () => {
  it('speaks the agreed Indonesian lines', () => {
    expect(LINES.id.ack).toEqual([
      'Baik, sebentar ya.',
      'Oke, saya cek dulu.',
      'Baik, saya pikirkan dulu.',
    ]);
    expect(LINES.id.approvalPrompt('Nova', 'delete_files')).toBe(
      'Nova ingin menghapus file. Silakan jawab di ponsel Anda.',
    );
  });

  it('takes no spoken answer as a decision, not even English', () => {
    for (const said of ['ya', 'tidak', 'yes', 'no', 'okay', 'boleh'])
      for (const language of ['id', 'ta'] as const)
        expect(approvalVoiceDecision(said, 'Nova', language)).toBeUndefined();
    expect(approvalVoiceDecision('yes', 'Nova', 'fr')).toBe('approve');
  });
});

describe('Tamil in the language list (ADR-069)', () => {
  it('is refused, and named in no answer, where the server does not offer it', async () => {
    for (const trial of [[], ['id']] as const) {
      const { get, put } = await app(trial);
      expect((await put({ language: 'ta' })).statusCode).toBe(400);
      expect((await get()).body).not.toContain('"ta"');
    }
    expect(await (await stored('ta', ['id'])).get('alice')).toBe('en');
  });

  it('is listed and saved where the server offers it', async () => {
    const { get, put } = await app(['id', 'ta']);
    expect((await get()).json()).toEqual({ language: 'en', trial_languages: ['id', 'ta'] });
    expect((await put({ language: 'ta' })).json()).toMatchObject({ language: 'ta' });
    expect((await get()).json()).toMatchObject({ language: 'ta' });
  });

  it('is offered without Indonesian, whose voices stay away', async () => {
    const { put } = await app(['ta']);
    expect((await put({ language: 'id' })).statusCode).toBe(400);
    expect(isAllowedVoice('cartesia-siti-en', ['ta'])).toBe(false);
  });

  it('an old app parses the answers and voices of anyone not on Tamil', async () => {
    const { get, put } = await app(['id', 'ta']);
    expect(oldLanguageSettingsSchema.safeParse((await get()).json()).success).toBe(true);
    const saved: unknown = (await put({ language: 'es' })).json();
    expect(oldLanguageSettingsSchema.safeParse(saved).success).toBe(true);
    expect(JSON.stringify(voiceList({ cartesia: true, xai: true, language: 'hi' }))).not.toContain(
      '"ta"',
    );
  });

  it('only Cartesia voices say they speak it, in a Tamil speaker’s list', () => {
    const list = voiceList({ cartesia: true, xai: true, language: 'ta' });
    expect(voiceListResponseSchema.parse(list).voices).toHaveLength(list.voices.length);
    for (const voice of list.voices)
      expect(voice.languages?.includes('ta'), voice.id).toBe(voice.id.startsWith('cartesia-'));
    expect(list.voices.some((voice) => isIndonesianVoice(voice.id))).toBe(false);
  });
});
