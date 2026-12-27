/**
 * How the Twring app works, screen by screen and task by task (ADR-052). Plain data: the Twring
 * guide sends all of it as one cached prompt block, and the connector can later serve single
 * sections to connected agents by id or keyword. Labels in quotes are the app's exact on-screen
 * copy (apps/mobile/src/app, apps/mobile/src/settings/sections); setup steps come from the site
 * pages (apps/site). When app copy changes, update the section in the same change. Facts only:
 * never add a step, price or feature that the app or site does not have. The connector is not on
 * npm; it is downloaded from the Twring server through the command the app shows.
 */
export interface AppGuideSection {
  id: string;
  title: string;
  keywords: string[];
  text: string;
}

export const APP_GUIDE_SECTIONS: readonly AppGuideSection[] = [
  {
    id: 'sign-in',
    title: 'Signing in and first start',
    keywords: [
      'sign in',
      'login',
      'email code',
      'google',
      'apple',
      'consent',
      'full',
      'onboarding',
    ],
    text: `"Sign in to Twring": "Continue with Google", on iPhone also Apple, and under "More options" "Continue with email". Email: type the "Email address", tap "Send code"; a 6-digit code arrives that works for 10 minutes (check spam if missing). "Send again" after a short wait, or "Use a different email". No password.
Consent ("Before you talk to your agent") explains which services handle your voice, words and files. "I agree" continues; "Not now" offers "Sign out".
"Twring is full for today": today's new places are used up. "Check again" checks whether a place is free now. "Can't reach Twring": check the connection, "Try again".
Onboarding: "Call the agent you already use.", then "Twring needs your microphone". "Allow microphone" shows the phone's prompt, then goes on to connect your agent.`,
  },
  {
    id: 'agents-tab',
    title: 'Agents tab (home)',
    keywords: ['home', 'agents', 'tabs', 'demo', 'search', 'call button'],
    text: `Bottom tabs: "Agents", "Recents", "Settings".
Agents lists your agents with a call button on each row. Tap a row to open its chat. The search button at the top right is "Search your chats". With none: "No agents yet. Connect one to call it." The row "Connect an agent" (or "Connect another agent") opens Connect. Touch and hold an agent for "Pin to top" or "Unpin". The Twring demo line is listed too; a few demo calls a day are allowed, and the row says when they are back.`,
  },
  {
    id: 'add-agent',
    title: 'Adding an agent (Connect)',
    keywords: ['connect', 'add agent', 'new agent', 'web address', 'url', 'key', 'model', 'openai'],
    text: `On Agents tap "Connect an agent" (the site calls it Connect Agent). "Where does your agent run?", then "Continue":
"On my computer or server": Hermes, Claude Code, Codex, Gemini CLI, or another agent you run yourself. See the Claude Code, Codex and Hermes sections.
"Online (web address)": "How does Twring reach it?" "Made for Twring" (best for voice), "Web service" (answers at its web address and streams its reply) or "OpenAI-style agent server" (OpenClaw and others that talk like ChatGPT); the agent's docs will say. Then "Agent address", "Key (optional)" (leave blank if not needed; stored encrypted, never shown again) and "Model (optional)" (leave empty unless the server asks). "Save and test" tests for up to 20 seconds; on failure "Try again" or "Edit connection".
"An AI app": see the AI apps section.
After connecting: "Name your agent", "Choose a voice", then "Call now" or "Later".`,
  },
  {
    id: 'connect-computer',
    title: 'Connecting an agent on your computer',
    keywords: ['computer', 'pair', 'command', 'terminal', 'node', 'code expired', 'connector'],
    text: `"Connect your computer": on the computer where your agent runs, open a terminal in your project folder and run the command shown. "Copy or share the command" sends it to the computer. It downloads the Twring connector from twring.com (never from npm). Needs Node.js 20 or newer; on Windows PowerShell use curl.exe and run the two parts one after the other. The app waits ("Waiting for your computer") while the code is valid. "That code expired": "Get a new code" and run the new command. Then "Which agent do you want to call?" and pick one. The computer must stay on and awake with the connector running.`,
  },
  {
    id: 'connect-claude-code',
    title: 'Claude Code',
    keywords: ['claude code', 'anthropic', 'allow edits', 'read only'],
    text: `Guide: twring.com/claude-code. In the app: "Connect an agent", "On my computer or server". Either paste the short message the app gives into Claude Code and approve the command it runs, or scan a code after running the command shown in your project folder. Claude Code appears; press Call. Connect in the folder Claude Code should work in. On a call it can read and search but not change files unless the connect command adds the allow-edits option from the Claude Code page. Needs Node.js 20 or newer and Claude Code signed in. Usage counts on your own Claude plan.`,
  },
  {
    id: 'connect-codex',
    title: 'Codex',
    keywords: ['codex', 'openai', 'sandbox'],
    text: `Guide: twring.com/codex. Same steps as Claude Code: "Connect an agent", "On my computer or server", paste the short message into Codex or scan a code after running the command shown. Needs Node.js 20 or newer and Codex signed in. Codex sends its answer whole, so Twring speaks once it is complete. On a call Codex is read-only unless the write option from the Codex page is added.`,
  },
  {
    id: 'connect-hermes',
    title: 'Hermes',
    keywords: ['hermes', 'plugin', 'gateway', 'approvals'],
    text: `Guide: twring.com/hermes. Twring is in the Hermes plugin catalog. On the machine where Hermes runs, install the Twring plugin and link it (commands on the Hermes page). In the app: "Connect an agent", "On my computer or server", scan the code Hermes shows. Start the Hermes gateway so the phone can reach it. Hermes asks approvals on your phone; answer by voice or tap. Scheduled jobs delivered to Twring ring you.`,
  },
  {
    id: 'ai-apps',
    title: 'AI apps (Claude, ChatGPT and others)',
    keywords: ['claude app', 'chatgpt', 'cursor', 'grok', 'connector', 'mcp', 'connected ai apps'],
    text: `Guide: twring.com/connector. They can ring and message you but not take a live call. In Connect choose "An AI app": "Add Twring in your AI app", add Twring as a custom connector in the app's settings with the address on the connector page, and sign in with the same account as this phone ("See how" opens the steps). Claude: Settings, Connectors, Add custom connector. ChatGPT: Settings, Apps and Connectors.
Settings, "Connected AI apps" lists them with when each was last used. "Remove" stops one; "Allow again" brings it back; "Add an AI app" opens the steps.`,
  },
  {
    id: 'agent-page',
    title: "An agent's page",
    keywords: [
      'agent page',
      'edit',
      'rename',
      'photo',
      'delete agent',
      'export',
      'new conversation',
      'clear chat',
      'connection',
    ],
    text: `Open an agent's chat, then tap its name at the top. Tap the name or photo to edit ("Change photo", "Remove photo", "Name" up to 60 characters, "Save"). Call button (not available while its computer is offline). "Voice and words": "Voice" and "Words to recognise". "Calls": past calls. "Chat": "Photos and files", "Export chat" (shares the chat as a text file), "Start new conversation" (the agent won't remember earlier messages), "Clear chat" (deletes your messages from Twring; the agent keeps its own memory). "Connection" shows how Twring reaches it. "Delete agent" removes its connection settings and saved key; the agent itself is not changed.`,
  },
  {
    id: 'voice',
    title: "Choosing an agent's voice",
    keywords: ['voice', 'sound', 'sample', 'speaker voice'],
    text: `Agent page, "Voice and words", "Voice": play a sample of each voice, pick one, "Save voice". If "This agent's voice is no longer available", choose another.`,
  },
  {
    id: 'words',
    title: 'Words to recognise',
    keywords: ['words', 'names', 'mishear', 'keyterms', 'vocabulary'],
    text: `Agent page, "Voice and words", "Words to recognise": names and places Twring should listen for. "Add a word", "Add", "Remove", then "Save words". Changes apply from your next call or voice note. The agent can also add words for you on a call.`,
  },
  {
    id: 'language',
    title: 'Language',
    keywords: ['language', 'hindi', 'spanish', 'tamil', 'speak'],
    text: `Settings, "Language you speak" opens the list of languages; pick the one you speak on calls. Some voices speak English only; the voice list notes which.
Tamil is in the list only when it shows "தமிழ்" (scroll down, it is near the end). Then calls start in Tamil, and what the agent asks permission for is answered on the phone's screen. With English chosen, or nothing chosen, a call can also change to Tamil by itself when you speak it; say "speak English" to go back. That lasts for one call.`,
  },
  {
    id: 'chats',
    title: 'Chats and search',
    keywords: ['chat', 'message', 'voice note', 'files', 'photos', 'search', 'retry'],
    text: `Tap an agent on Agents to open its chat: messages and calls with that agent. Type, send voice notes, photos and files, or tap call. Long-press a message to delete it. "Retry" on a failed message. "Cut off": the full reply is longer. "Interrupted": the agent may have started; its answer appears if it finishes. "Search your chats" (top right of Agents) searches chats on this phone. Agent page, "Photos and files" lists every photo and file in the chat.`,
  },
  {
    id: 'call-screen',
    title: 'On a call',
    keywords: ['call', 'mute', 'end', 'speaker', 'bluetooth', 'interrupt', 'captions'],
    text: `Shows the agent, its status, the call time and captions. "Mute" (Twring cannot hear you; tap again to unmute), "End", "Audio" (speaker, phone, headset, "Bluetooth and more"). Talk over the agent any time and it stops speaking. "Call lost" or "Call ended" shows how long it lasted, sometimes with a reference code to give support. Each call has a maximum length and there is a daily calling allowance.`,
  },
  {
    id: 'history',
    title: 'Recents',
    keywords: ['recents', 'history', 'missed', 'call log', 'delete call'],
    text: `Recents tab: your call list. Missed calls show "Missed". Tap a call to call back. Swipe or long-press a call for "Delete". "Clear all" asks "Clear Recents?": it deletes the call list from Twring, calls in your chats stay, and it can't be undone.`,
  },
  {
    id: 'ring-me',
    title: 'Rings',
    keywords: [
      'ring',
      'incoming',
      'decline',
      'reply',
      'quiet hours',
      'do not disturb',
      'test ring',
      'ready to ring',
    ],
    text: `An agent rings full screen, even when locked, with its "Reason". Answer, "Decline", or "Reply instead" (a quick reply or up to 60 typed characters, then "Send reply and decline"). A ring lasts about 30 seconds; each agent can ring at most 6 times an hour. An agent that rings while you are on a call rings after you hang up.
Settings, Calls: "Ready to ring" lists what to allow: "Microphone", "Notifications", "Calls on the lock screen", on Android "Battery: unrestricted", optional "Ring in Do Not Disturb". "Send me a test ring" rings once. "Do not disturb": agents cannot ring you. "Quiet hours": no rings between "Starts" and "Ends". "When work finishes": "Ring me" or "Send a message". Ask Claude Code or Codex in a call or chat to ring you when a job is done.`,
  },
  {
    id: 'settings',
    title: 'Settings',
    keywords: [
      'settings',
      'sign out',
      'feedback',
      'privacy',
      'transcripts',
      'calling time',
      'about',
      'username',
      'twring id',
    ],
    text: `Top to bottom: "Signed in as" and "Sign out" (any call ends; agents stay saved). When they show there: "Username" (optional, only you and Twring support see it) and "Twring ID" (tap to copy; give it to support so they can find your account). Calls: "Today's calling", "Ready to ring", "Send me a test ring", "Do not disturb", "Quiet hours", "When work finishes", "Call transcripts in chat" (what was said appears on the call in its chat, not in private chats). "Language you speak". "Connected AI apps". Help: "Try the demo call", "Send feedback" (type what happened and on which phone, then "Send"), "Privacy". Advanced: "Use your own voice service", "Private chats", "Use my own server". "Delete my data", "Delete account". About: "Version and build", "Terms", "Privacy policy", "Open-source licences".`,
  },
  {
    id: 'voice-accounts',
    title: 'Your own voice service',
    keywords: ['deepgram', 'cartesia', 'xai', 'own key', 'voice service', 'listening'],
    text: `Settings, Advanced, "Use your own voice service": add your own Deepgram, Cartesia or xAI key ("Add key", "Paste your key", "Save", "Replace", "Remove"). "Where do I get a key?" opens that company's website. "Listening": choose Deepgram or xAI to listen on calls. Without a key Twring's own voice service is used. Only Deepgram, Cartesia and xAI keys go here, never a key for an AI model such as Anthropic, OpenAI or Gemini. Paste keys only in this screen; never say them on a call.`,
  },
  {
    id: 'private-chats',
    title: 'Private chats',
    keywords: [
      'private',
      'encrypted',
      'devices',
      'recovery key',
      '12 words',
      'pair phone',
      'safety code',
    ],
    text: `Settings, Advanced, "Private chats": only your phone and your computer can read them. Pair with your computer: scan its code ("Type the code instead" for the 16 characters), then tap "Yes, same number" only if the safety number matches exactly. If the code expired or was used, ask your agent on the computer for a new pairing code. "Devices": up to 5 phones and computers; approve a new phone with "Tap to approve", remove one to make room. "Recovery key": "Show my 12 words", write them on paper in order, "I wrote them down"; Twring never sees them. A new phone can "Use my recovery key". Never say the words on a call.`,
  },
  {
    id: 'own-server',
    title: 'Using your own Twring server',
    keywords: ['self host', 'own server', 'join server', 'scan server code'],
    text: `Guide: twring.com/self-hosting. Settings, Advanced, "Use my own server": "Scan the code" your server printed, or "Type the address instead" (server address and code). To join another server, sign out first ("Sign out and continue"), then enter "Your name on this server".`,
  },
  {
    id: 'account-delete',
    title: 'Deleting data or the account',
    keywords: ['delete', 'data', 'account', 'privacy'],
    text: `Settings: "Delete my data" removes your agents, their saved keys and your history; your account stays; it asks first. "Delete account" deletes everything Twring keeps and signs you out; it asks twice and cannot be undone. Neither changes your agents themselves. Without the app: twring.com/account-deletion.`,
  },
  {
    id: 'troubleshooting',
    title: 'Common problems',
    keywords: [
      'offline',
      'not answering',
      'cannot hear',
      'microphone',
      'no ring',
      'help',
      'support',
    ],
    text: `Agent does not answer or shows offline: the computer must be on and awake with the connector running. The agent's "Connection" page says what is wrong ("Twring can't reach your computer..."; "This computer was removed" with "Pair again"; a web address agent offers "Change web address or key"). If it stays offline: "Connect another agent", "On my computer or server", link again.
It cannot hear you: allow the microphone for Twring in the phone's settings; try "Audio"; check "Mute".
No ring: Settings, "Ready to ring"; check Do not disturb and quiet hours; the phone must be signed in to the same account as the agent.
Help: twring.com/support or support@twring.com (a person replies within 2 working days), or Settings, "Send feedback".`,
  },
];

/** Joins sections into one plain-text block (the guide's cached system prompt part). */
export function renderAppGuide(sections: readonly AppGuideSection[] = APP_GUIDE_SECTIONS): string {
  return [
    'THE TWRING APP, SCREEN BY SCREEN. Labels in quotes are the exact words on screen.',
    ...sections.map((section) => `## ${section.title}\n${section.text}`),
  ].join('\n\n');
}
