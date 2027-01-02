import { describe, expect, it, vi } from 'vitest';
import { createPrerecordedTranscriber } from './deepgram-prerecorded';
import type { PrerecordedTranscriptionError } from './deepgram-prerecorded';

const audio = new Uint8Array([1, 2, 3]);
const answer = (transcript: string) =>
  new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript }] }] } }), {
    status: 200,
  });

describe('prerecorded Deepgram transcription', () => {
  it('sends the raw audio with auth and required query, and trims the transcript', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(answer(' hello '));
    expect(await createPrerecordedTranscriber('secret', fetcher)(audio, 'audio/mp4')).toBe('hello');
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe(
      'https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&language=en&mip_opt_out=true',
    );
    expect(init?.headers).toEqual({ Authorization: 'Token secret', 'Content-Type': 'audio/mp4' });
    expect(init?.method).toBe('POST');
    expect(init?.body).toEqual(Buffer.from(audio));
  });

  it('listens for the agent’s words, each as its own keyterm', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(answer('hi Gowri'));
    await createPrerecordedTranscriber('secret', fetcher)(audio, 'audio/mp4', undefined, [
      'Gowri',
      'Light sail',
    ]);
    expect(fetcher.mock.calls[0]![0]).toBe(
      'https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&language=en&mip_opt_out=true&keyterm=Gowri&keyterm=Light+sail',
    );
  });

  it('a word list the provider refuses never costs the voice note: it goes again without', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{"err_msg":"too many keyterm tokens"}', { status: 400 }))
      .mockResolvedValueOnce(answer('hi there'));
    const dropped: number[] = [];
    const transcribe = createPrerecordedTranscriber('secret', fetcher, 60_000, (status) =>
      dropped.push(status),
    );
    expect(await transcribe(audio, 'audio/mp4', undefined, ['Gowri'])).toBe('hi there');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1]![0]).not.toContain('keyterm');
    expect(dropped).toEqual([400]);
  });

  it('a refusal without words is a failure, as before', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 400 }));
    await expect(
      createPrerecordedTranscriber('secret', fetcher, 0)(audio, 'audio/mp4'),
    ).rejects.toMatchObject({ code: 'provider_failure' });
  });
  it('rejects an empty transcript', async () => {
    await expect(
      createPrerecordedTranscriber('key', vi.fn<typeof fetch>().mockResolvedValue(answer('  ')))(
        audio,
        'audio/mp4',
      ),
    ).rejects.toMatchObject({ code: 'empty' } satisfies Partial<PrerecordedTranscriptionError>);
  });
  it('retries a provider error once, then gives up', async () => {
    const failing = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 500 }));
    await expect(
      createPrerecordedTranscriber('key', failing, 0)(audio, 'audio/mp4'),
    ).rejects.toMatchObject({ code: 'provider_failure' });
    expect(failing).toHaveBeenCalledTimes(2);
    const flaky = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(answer('second try'));
    expect(await createPrerecordedTranscriber('key', flaky, 0)(audio, 'audio/mp4')).toBe(
      'second try',
    );
  });
  it('does not retry an empty transcript', async () => {
    const empty = vi.fn<typeof fetch>().mockResolvedValue(answer(''));
    await expect(
      createPrerecordedTranscriber('key', empty, 0)(audio, 'audio/mp4'),
    ).rejects.toMatchObject({ code: 'empty' });
    // One hearing in each language it is tried in, and no second round.
    expect(empty).toHaveBeenCalledTimes(3);
  });
  it('times out after 30 seconds', async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn<typeof fetch>().mockImplementation(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      );
      const result = createPrerecordedTranscriber('key', fetcher)(audio, 'audio/mp4');
      const assertion = expect(result).rejects.toMatchObject({ code: 'timeout' });
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a voice note in another language than the chosen one', () => {
  type Heard = { transcript: string; confidence?: number; languages?: string[] } | Response;
  const provider = (heard: Record<string, Heard>) =>
    vi.fn<typeof fetch>().mockImplementation((url) => {
      const language = new URL(url).searchParams.get('language')!;
      const result = heard[language]!;
      if (result instanceof Response) return Promise.resolve(result);
      return Promise.resolve(
        new Response(JSON.stringify({ results: { channels: [{ alternatives: [result] }] } })),
      );
    });
  const urlOf = (url: unknown) => new URL(url as string);
  const languages = (fetcher: ReturnType<typeof provider>) =>
    fetcher.mock.calls.map(([url]) => urlOf(url).searchParams.get('language'));
  const hear = (fetcher: typeof fetch, language?: 'en' | 'de' | 'ta', seen?: unknown[]) =>
    createPrerecordedTranscriber('key', fetcher, 0, undefined, (r) => seen?.push(r))(
      audio,
      'audio/mp4',
      undefined,
      ['Gowri'],
      undefined,
      language,
    );
  const NOTHING = { transcript: '', confidence: 0 };

  it('heard as nothing in English, it is heard again and sent', async () => {
    const seen: unknown[] = [];
    const fetcher = provider({
      en: NOTHING,
      multi: { transcript: 'Hola, ¿qué tal?', confidence: 0.99, languages: ['es'] },
      ta: { transcript: 'x', confidence: 0.6 },
    });
    await expect(hear(fetcher, undefined, seen)).resolves.toBe('Hola, ¿qué tal?');
    expect(languages(fetcher)).toEqual(['en', 'multi', 'ta']);
    expect(urlOf(fetcher.mock.calls[1]![0]).search).not.toContain('keyterm');
    expect(urlOf(fetcher.mock.calls[1]![0]).search).toContain('mip_opt_out=true');
    expect(seen).toEqual([
      {
        first: 'en',
        firstEmpty: true,
        used: 'multi',
        confidence: { first: 0, multi: 0.99, ta: 0.6 },
      },
    ]);
  });

  it('a few unsure words give way to a sure hearing, Tamil included', async () => {
    const fetcher = provider({
      en: { transcript: 'Now like Holly', confidence: 0.68 },
      multi: { transcript: 'Nalai', confidence: 0.53 },
      ta: { transcript: 'நாளை காலை', confidence: 0.98 },
    });
    await expect(hear(fetcher)).resolves.toBe('நாளை காலை');
  });

  it('a sure first hearing is never heard again', async () => {
    const fetcher = provider({ en: { transcript: 'Yes.', confidence: 0.99 } });
    await expect(hear(fetcher)).resolves.toBe('Yes.');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('unsure second hearings never replace the words, nor fill an empty note', async () => {
    const unsure = { transcript: 'Mail iltima', confidence: 0.7 };
    await expect(
      hear(provider({ en: { transcript: 'Nail', confidence: 0.6 }, multi: unsure, ta: unsure })),
    ).resolves.toBe('Nail');
    await expect(hear(provider({ en: NOTHING, multi: unsure, ta: unsure }))).rejects.toMatchObject({
      code: 'empty',
    });
  });

  it('a second hearing that fails costs nothing that was heard', async () => {
    const down = () => new Response('', { status: 503 });
    await expect(
      hear(provider({ en: { transcript: 'Hey', confidence: 0.7 }, multi: down(), ta: down() })),
    ).resolves.toBe('Hey');
    await expect(hear(provider({ en: NOTHING, multi: down(), ta: down() }))).rejects.toMatchObject({
      code: 'empty',
    });
  });

  it('English is heard for someone who chose German, and Tamil is not tried twice', async () => {
    const yes = { transcript: 'Yes.', confidence: 1 };
    await expect(hear(provider({ de: NOTHING, multi: yes, ta: NOTHING }), 'de')).resolves.toBe(
      'Yes.',
    );
    const fetcher = provider({ ta: NOTHING, multi: yes });
    await expect(hear(fetcher, 'ta')).resolves.toBe('Yes.');
    expect(languages(fetcher)).toEqual(['ta', 'multi']);
  });
});

describe('prerecorded transcription with a person’s own key', () => {
  it('sends the key given for this note instead of the server key', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(answer('hi'));
    await createPrerecordedTranscriber('server-key', fetcher)(
      audio,
      'audio/mp4',
      undefined,
      [],
      'own-key',
    );
    expect(fetcher.mock.calls[0]![1]?.headers).toMatchObject({ Authorization: 'Token own-key' });
  });

  it.each([401, 402, 403])(
    'a refused key (%i) is not retried, with or without words',
    async (status) => {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status }));
      const onKeytermsRefused = vi.fn();
      const transcribe = createPrerecordedTranscriber('k', fetcher, 0, onKeytermsRefused);
      await expect(transcribe(audio, 'audio/mp4', undefined, ['Gowri'])).rejects.toMatchObject({
        code: 'provider_failure',
        status,
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(onKeytermsRefused).not.toHaveBeenCalled();
    },
  );
});
