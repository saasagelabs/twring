import { describe, expect, it } from 'vitest';
import { chooseHearing, needsSecondHearing, NOT_HEARD, type Hearing } from './note-hearings';

const heard = (
  transcript: string,
  confidence: number,
  languages: string[] = [],
  seconds = 2,
): Hearing => ({ transcript, confidence, languages, seconds });

// The words and numbers of real hearings of synthetic speech (2 Jan 2027).
describe('which hearing of a voice note is used', () => {
  it.each<[string, Hearing, boolean]>([
    ['a sure sentence', heard('What is my plan for today?', 1), false],
    ['one sure word', heard('Yes.', 0.99, [], 1.1), false],
    ['nothing', NOT_HEARD, true],
    ['an unsure sentence', heard('Nianda Panitaka.', 0.73), true],
    ['two sure words in four seconds', heard('Meeting reminder', 0.99, [], 4), true],
  ])('%s', (_name, first, again) => {
    expect(needsSecondHearing(first)).toBe(again);
  });

  it.each<[string, Hearing, Hearing, Hearing, 'first' | 'multi' | 'ta']>([
    [
      'mixed Tamil and English, heard as its two English words',
      heard('Meeting reminder', 0.99, [], 4),
      heard('Nalik Yani kode meeting kita ke reminder set pan', 0.82, ['ms']),
      heard('நாளைக்கு எனக்கு ஒரு மீட்டிங் இருக்கு', 0.98),
      'ta',
    ],
    [
      'Tamil that both models write as it sounds in English letters',
      heard('Sapitia.', 0.82),
      heard('Sapitia,', 0.63, ['en']),
      heard('சாப்பிட்டியா?', 0.98),
      'ta',
    ],
    [
      'Tamil the many-language model is sure of in Latin letters, and the Tamil one surer',
      heard('Reminder', 0.89, [], 4),
      heard('Nalik enakotan meeting kita ke reminder', 0.97, ['ms']),
      heard('நாளைக்கு எனக்கு ஒரு மீட்டிங் இருக்கு', 0.99),
      'ta',
    ],
    [
      'two English hearings that disagree',
      heard('On the file, delete.', 0.87),
      heard('On the file, delete Panade Vacabeda.', 1, ['en']),
      heard('அந்த ஃபைல் டெலீட் பண்ணாத', 0.97),
      'ta',
    ],
    [
      'Tamil both can write',
      NOT_HEARD,
      heard('எனக்கு ஒரு நல்ல படம் சொல்லு.', 0.91, ['ta']),
      heard('எனக்கு ஒரு நல்ல படம் சொல்லு', 1),
      'multi',
    ],
    [
      'Japanese, which the Tamil model writes too',
      heard('Ashton Oyoteo', 0.76),
      heard('明日の予定を確認してくれますか', 1, ['ja']),
      heard('அஷ்டன யோட்டையோ', 0.89),
      'multi',
    ],
    [
      'quiet English heard twice the same',
      heard('Delete that file but keep the backup.', 0.89),
      heard('Delete that file, but keep the backup', 0.95, ['en']),
      heard('டெலீட் தட் ஃபைல் ப கீப்', 0.85),
      'first',
    ],
    [
      'loud English: the English model knows English best',
      heard('Go ahead and merge.', 0.91),
      heard('Go ahead of merchant.', 0.99, ['en']),
      heard('கௌ அகர்மள்.', 0.72),
      'first',
    ],
    [
      'nothing sure anywhere',
      NOT_HEARD,
      heard('Ketiam puas awak.', 0.78, ['ms']),
      heard('கேத்யாம் பூ ஆசையாய்', 0.63),
      'first',
    ],
  ])('%s', (_name, first, multi, ta, used) => {
    expect(chooseHearing('en', { first, multi, ta })).toBe(used);
  });

  it('English from someone who chose German stays English', () => {
    expect(
      chooseHearing('de', {
        first: NOT_HEARD,
        multi: heard('Can you check the server?', 1, ['en']),
        ta: heard('ஹேய் கேன் யூ செக்', 0.93),
      }),
    ).toBe('multi');
  });
});
