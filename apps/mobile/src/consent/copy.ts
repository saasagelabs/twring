/** The one-time consent screen, before personal data goes to a speech service or an AI agent. */
export const CONSENT_COPY = {
  title: 'Before you talk to your agent',
  intro: 'Twring is the phone line. When you use it, these services handle what you share:',
  items: [
    {
      title: 'Your voice',
      body: "Deepgram turns your speech into text and your agent's reply into a voice. If you choose a Cartesia or xAI voice, that service makes the voice instead.",
    },
    {
      title: 'Your words and files',
      body: 'What you say, type or attach (messages, photos, files) goes to the agent you connect, such as Claude Code or Codex, and the AI company behind it.',
    },
    {
      title: 'The Twring guide',
      body: 'The Twring guide is an AI line that answers questions about Twring. What you say to it goes to Anthropic, the AI company behind it, and the same voice service.',
    },
    {
      title: "Twring's servers",
      body: "Twring's servers carry your call audio, transcripts, messages and files between these services. They keep your account email and your chats as the privacy policy says.",
    },
  ],
  aiLine: 'Agents are AI, and the voices you hear are computer-made.',
  privacy: 'Read the privacy policy',
  agree: 'I agree',
  notNow: 'Not now',
  needed: 'Twring needs this to make calls and send messages. You can sign out instead.',
  signOut: 'Sign out',
} as const;
