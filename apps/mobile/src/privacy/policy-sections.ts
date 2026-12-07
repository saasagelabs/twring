import { SUPPORT_EMAIL } from './account-deletion';

/** Each block: a question a user would ask, answered in plain words (docs/PRIVACY.md). */
export const PRIVACY_SECTIONS: readonly { title: string; body: readonly string[] }[] = [
  {
    title: 'Who can use Twring',
    body: ['Twring is for adults 18 and over.'],
  },
  {
    title: 'Your voice',
    body: [
      'While you are on a call, your voice streams to our speech provider (Deepgram) to turn it into text, and the reply streams back as speech.',
      'Twring never records or stores call audio.',
      'Voice-note audio is sent to Deepgram for transcription and is not kept by Twring. The transcript is kept as a chat message until you clear it.',
    ],
  },
  {
    title: 'Does Twring keep my chats?',
    body: [
      "Yes. The messages you type to an agent and its written replies are kept, encrypted, so you can read them later. Calls appear in a chat as a card with their length, plus the transcript if you turned on Transcript in chat. Twring never records call audio. Clear a chat from the agent's page, or delete all your data in Settings.",
      'To let you search your chats, the app keeps a copy of their text on this phone. It never leaves the phone and is removed when you sign out or delete your data.',
    ],
  },
  {
    title: 'What you say',
    body: [
      'The text of what you say goes to your own agent, the one you connected, so it can answer. What your agent does with it is up to that agent.',
      'Twring never records call audio. Call transcripts are saved in a chat only if you turn that on. Messages you type in a chat are kept (see “Does Twring keep my chats?”).',
    ],
  },
  {
    title: 'What Twring keeps',
    body: [
      'Your account: you sign in with Google, Apple or an email code. Our sign-in service (Supabase) keeps your email address, and the name and picture Google or Apple shares. Twring never sees a Google or Apple password.',
      "Your agents' settings: name, address, voice, and the words to listen for.",
      "Each agent's key, encrypted. Twring shows it to no one, including you.",
      'For each computer you link: its name, the agents it found, and whether it is online.',
      'A short summary of each call: which agent, when, how long, how it ended, and usage counts. Only your last 200 calls are kept.',
    ],
  },
  {
    title: 'The camera',
    body: [
      'Twring uses the camera only to scan the code your computer shows when you link it. The picture stays on your phone and is never stored or sent.',
    ],
  },
  {
    title: 'Who processes it',
    body: [
      'Supabase handles sign-in. LiveKit carries the call audio. Deepgram turns speech into text. Deepgram or Cartesia, depending on the voice you pick, turns text into speech. Your own agent gets the text of what you say. On a call to the Twring guide, Anthropic gets the text of what you say instead.',
    ],
  },
  {
    title: 'Deleting it',
    body: [
      'Delete an agent to remove its settings and key. Use Delete my data in Settings to remove everything Twring keeps for you at once.',
      'Use Delete account in Settings to delete your data and your sign-in account, then sign out.',
    ],
  },
  {
    title: 'Questions',
    body: ['Twring is run by Gowrishankar Sivasankaran.', `Write to ${SUPPORT_EMAIL}.`],
  },
];

export const PRIVACY_POLICY_URL = 'https://twring.com/privacy';
export const TERMS_URL = 'https://twring.com/terms/';

/** The one honest line Settings shows above the data rows (UX spec 5.13). */
export const PRIVACY_SUMMARY =
  'Twring never records call audio. Call transcripts are saved in a chat only if you turn that on.';
