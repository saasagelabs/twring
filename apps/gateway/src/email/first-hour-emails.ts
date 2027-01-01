import type { ConnectAgentKey } from '@twring/contracts';

/**
 * The emails of someone's first hour (ADR-083). Fixed text only, plus a line or message this server
 * wrote and a name from the table below: nothing a person typed ever goes in. No tracking.
 * They look like the other Twring emails: black, with the blue card.
 */
export interface EmailWords {
  subject: string;
  text: string;
  html: string;
}

/** Opens straight on the store button for the phone in hand. */
export const GET_APP_URL = 'https://twring.com/join/#app';

/** The one picture: the same file for everyone, so loading it tells nobody who opened what. */
const MARK_URL = 'https://twring.com/email/twring-mark.png';
const HEAD = "font-family:Manrope,'Segoe UI',Helvetica,Arial,sans-serif;";
const BODY = "font-family:Inter,'Segoe UI',Helvetica,Arial,sans-serif;";
const TABLE = '<table role="presentation" cellpadding="0" cellspacing="0" border="0"';
const escape = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const title = (text: string): string =>
  `<tr><td style="padding:0 0 26px;${HEAD}font-size:34px;line-height:41px;font-weight:700;letter-spacing:-0.6px;color:#ffffff;">${escape(text)}</td></tr>`;
const paragraph = (text: string): string =>
  `<tr><td style="padding:0 0 18px;${BODY}font-size:17px;line-height:28px;color:#d5dade;">${escape(text)}</td></tr>`;
/** Twring's mark on the blue card. The plain colours are for mail apps that draw no gradient. */
const card = (inner: string): string =>
  `<tr><td style="padding:0 0 30px;">${TABLE} width="100%" bgcolor="#06343d" style="border-radius:20px;border:1px solid #1c7f8f;background-color:#06343d;background-image:linear-gradient(135deg,#0b5f6e 0%,#04222a 46%,#000000 100%);"><tr><td align="center" style="padding:32px 24px 24px;"><img src="${MARK_URL}" width="132" alt="Twring" style="display:block;width:132px;height:auto;border:0;"></td></tr>${inner}</table></td></tr>`;
/** The padding is on the cell: Outlook on Windows draws none on a link. */
const button = (label: string, url: string): string =>
  `<tr><td align="center" style="padding:4px 24px 34px;">${TABLE}><tr><td align="center" bgcolor="#19D6F2" style="border-radius:14px;padding:15px 44px;"><a href="${escape(url)}" style="display:inline-block;${BODY}font-size:17px;line-height:22px;font-weight:600;text-decoration:none;color:#000000;">${escape(label)}</a></td></tr></table></td></tr>`;
/** What to copy, exactly as written, on its own. Mail apps turn an address into a link by
 * themselves, in a blue nobody can read here, so the short line's address already is one. */
const shortLine = (words: string): string => {
  const at = words.lastIndexOf(' ') + 1;
  const address = escape(words.slice(at));
  return `<tr><td align="center" style="padding:0 20px 34px;${BODY}font-size:20px;line-height:31px;font-weight:600;color:#ffffff;word-break:break-word;">${escape(words.slice(0, at))}<a href="https://${address}" style="color:#19d6f2;text-decoration:none;">${address}</a></td></tr>`;
};
const longMessage = (words: string): string =>
  `<tr><td style="padding:0 0 26px;">${TABLE} width="100%" bgcolor="#0d1215" style="border-radius:14px;background-color:#0d1215;border:1px solid #2a3238;"><tr><td style="padding:20px 22px;${BODY}font-size:16px;line-height:26px;color:#ffffff;word-break:break-word;">${escape(words).replace(/\n/g, '<br>')}</td></tr></table></td></tr>`;
const steps = (list: readonly string[]): string =>
  list
    .map(
      (text, index) =>
        `<tr><td style="padding:16px 0 ${index === list.length - 1 ? 26 : 16}px;border-top:1px solid #23292f;">${TABLE} width="100%"><tr><td width="40" valign="top" style="${HEAD}font-size:22px;line-height:27px;font-weight:700;color:#19d6f2;">${index + 1}</td><td valign="top" style="${BODY}font-size:17px;line-height:27px;color:#ffffff;">${escape(text)}</td></tr></table></td></tr>`,
    )
    .join('');
const page = (subject: string, preview: string, why: string, body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>${escape(subject)}</title></head><body bgcolor="#000000" style="margin:0;padding:0;background-color:#000000;-webkit-text-size-adjust:100%;"><div style="display:none;max-height:0;overflow:hidden;">${escape(preview)}</div>${TABLE} width="100%" bgcolor="#000000" style="background-color:#000000;"><tr><td align="center" style="padding:36px 20px 48px;">${TABLE} width="560" style="width:100%;max-width:560px;text-align:left;">${body}<tr><td style="padding:22px 0 0;border-top:1px solid #23292f;${BODY}font-size:14px;line-height:22px;color:#98a1aa;">${escape(why)}<br>Twring is made by SaaSage Labs.</td></tr></table></td></tr></table></body></html>`;

/** An hour after joining with no app, or when the person asks for the link on the join page. */
export function getAppEmail(): EmailWords {
  const joined = "You joined Twring, but the app isn't on your phone yet.";
  const stuck = 'Stuck? Just reply. A person reads it.';
  const subject = 'Your Twring app is one tap away';
  return {
    subject,
    text: `Hi,

${joined}

Open this email on your phone and tap the link. Then sign in with this same email.

Get the app: ${GET_APP_URL}

${stuck}`,
    html: page(
      subject,
      'Open this on your phone and tap the button.',
      'You are getting this because you joined Twring with this email.',
      title('Your app is one tap away') +
        card(button('Get the app', GET_APP_URL)) +
        paragraph(joined) +
        steps([
          'Open this email on your phone and tap the button.',
          'Install Twring, then sign in with this same email.',
          'Connect your agent and call it.',
        ]) +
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
  const subject = `Your Twring ${line === 'short' ? 'line' : 'message'} for ${name}`;
  return {
    subject,
    text: `${how}\n\n${words}\n\n${expires}`,
    html: page(
      subject,
      how,
      'You are getting this because you asked for it in the Twring app.',
      title(`Connect ${name}`) +
        paragraph(how) +
        (line === 'short' ? card(shortLine(words)) : longMessage(words)) +
        paragraph(expires),
    ),
  };
}
