import type { ConnectAgentKey } from '@twring/contracts';

/**
 * The emails of someone's first hour (ADR-083). Fixed text only, plus a line or message this server
 * wrote and a name from the table below: nothing a person typed ever goes in. No images, no
 * tracking.
 */
export interface EmailWords {
  subject: string;
  text: string;
  html: string;
}

/** Opens straight on the store button for the phone in hand. */
export const GET_APP_URL = 'https://twring.com/join/#app';

const FONT = 'font-family:Arial,Helvetica,sans-serif;color:#10181f;';
const escape = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const paragraph = (text: string): string =>
  `<p style="margin:0 0 20px;font-size:17px;line-height:26px;${FONT}">${escape(text)}</p>`;
/** The padding is on the cell: Outlook on Windows draws none on a link. */
const button = (label: string, url: string): string =>
  `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 28px;"><tr><td align="center" bgcolor="#19D6F2" style="border-radius:14px;padding:15px 40px;"><a href="${escape(url)}" style="display:inline-block;font-size:17px;line-height:22px;font-weight:bold;text-decoration:none;font-family:Arial,Helvetica,sans-serif;color:#000000;">${escape(label)}</a></td></tr></table>`;
/** What to copy, exactly as written, on its own. */
const box = (text: string): string =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px;"><tr><td bgcolor="#F2F5F7" style="padding:16px 18px;font-size:17px;line-height:26px;word-break:break-word;${FONT}">${escape(text).replace(/\n/g, '<br>')}</td></tr></table>`;
const page = (body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body style="margin:0;padding:0;background:#ffffff;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff"><tr><td style="padding:24px;"><div style="max-width:520px;">${body}</div></td></tr></table></body></html>`;

/** An hour after joining with no app, or when the person asks for the link on the join page. */
export function getAppEmail(): EmailWords {
  const joined = "You joined Twring, but the app isn't on your phone yet.";
  const stuck = 'Stuck? Just reply. A person reads it.';
  return {
    subject: 'Your Twring app is one tap away',
    text: `Hi,

${joined}

Open this email on your phone and tap the link. Then sign in with this same email.

Get the app: ${GET_APP_URL}

${stuck}`,
    html: page(
      paragraph('Hi,') +
        paragraph(joined) +
        paragraph(
          'Open this email on your phone and tap the button. Then sign in with this same email.',
        ) +
        button('Get the app', GET_APP_URL) +
        paragraph(stuck),
    ),
  };
}

/** How the email names an agent, and where the person talks to it. */
function agentWords(agent: ConnectAgentKey | undefined): { name: string; where: string } {
  switch (agent) {
    case 'claude-code':
      return { name: 'Claude Code', where: 'On your computer, open Claude Code and' };
    case 'codex':
      return { name: 'Codex', where: 'On your computer, open Codex and' };
    case 'hermes':
      return { name: 'Hermes', where: 'In the chat you use with Hermes,' };
    case 'ai-app':
    case 'other':
    case undefined:
      return { name: 'your agent', where: 'In the chat you use with your agent,' };
    default: {
      const never: never = agent;
      throw new Error(`unknown agent ${String(never)}`);
    }
  }
}

/** "Email it to me": the short line, or the long message, to give to the agent. */
export function connectLineEmail(
  agent: ConnectAgentKey | undefined,
  line: 'short' | 'long',
  words: string,
): EmailWords {
  const { name, where } = agentWords(agent);
  const how = `${where} ${line === 'short' ? 'type this' : 'paste this message'}:`;
  const expires =
    'It stops working 10 minutes after Twring showed it. If that happens, open Twring, make a new one and email it again.';
  return {
    subject: `Your Twring ${line === 'short' ? 'line' : 'message'} for ${name}`,
    text: `${how}\n\n${words}\n\n${expires}`,
    html: page(paragraph(how) + box(words) + paragraph(expires)),
  };
}
