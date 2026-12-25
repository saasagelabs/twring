import type { FastifyInstance } from 'fastify';

import { escapeHtml } from './markdown';
import { PRIVACY_BODY_HTML } from './privacy.generated';

/** Who runs this Twring, from config (CORD_OPERATOR_NAME, CORD_OPERATOR_URL, CORD_SUPPORT_EMAIL). */
export interface PublicPagesConfig {
  operatorName: string;
  /** Where the operator's name links, e.g. their X profile (https, checked by config). */
  operatorUrl?: string;
  supportEmail: string;
}

/**
 * The twring.com look (black, cyan, light display type) in one inline sheet: the CSP loads
 * nothing, so the site's web fonts appear only where the reader has them installed.
 */
const STYLE = `
:root { color-scheme: dark; --bg: #000; --line: rgba(255,255,255,0.08);
  --line-strong: rgba(255,255,255,0.14); --cyan: #19D6F2; --cyan-line: rgba(25,214,242,0.35);
  --cyan-tint: rgba(25,214,242,0.07); --text: #fff; --text-sec: rgba(255,255,255,0.72);
  --text-ter: rgba(255,255,255,0.5);
  --display: "Manrope", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --body: "Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
* { box-sizing: border-box; }
body { margin: 0; color: var(--text); font: 1rem/1.7 var(--body); -webkit-font-smoothing: antialiased;
  background: var(--bg) radial-gradient(56rem 28rem at 50% -12rem, rgba(25,214,242,0.12), transparent 70%) no-repeat; }
.top, main, footer { max-width: 46rem; margin: 0 auto; padding-left: 1rem; padding-right: 1rem; }
.top { padding-top: 1.25rem; padding-bottom: 1.25rem; border-bottom: 1px solid var(--line); }
.logo { display: inline-flex; align-items: center; gap: 0.625rem; border: 0; color: var(--text); }
.wordmark { font: 200 1.5rem/1 var(--display); letter-spacing: -0.02em; text-shadow: 0 0 18px rgba(25,214,242,0.35); }
main { padding-top: 3.5rem; padding-bottom: 4rem; }
.eyebrow { margin: 0 0 1.125rem; font: 0.75rem/1 var(--mono); letter-spacing: 3px; text-transform: uppercase; color: var(--cyan); }
h1 { margin: 0 0 1.75rem; font: 200 clamp(2.375rem, 8vw, 3.625rem)/1.05 var(--display); letter-spacing: -0.03em; }
h2 { margin: 3.5rem 0 1rem; padding-top: 1.75rem; border-top: 1px solid var(--line);
  font: 300 clamp(1.3125rem, 3.4vw, 1.625rem)/1.3 var(--display); letter-spacing: -0.01em; }
h3 { margin: 2rem 0 0.5rem; font: 400 1.125rem/1.4 var(--display); }
p, li { color: var(--text-sec); }
strong { color: var(--text); font-weight: 600; }
a { color: var(--cyan); text-decoration: none; border-bottom: 1px solid var(--cyan-line); }
a:hover { border-bottom-color: var(--cyan); }
a:focus-visible { outline: 2px solid var(--cyan); outline-offset: 3px; border-radius: 2px; }
ul, ol { padding-left: 1.25em; } li { margin: 0.625rem 0; } li::marker { color: var(--cyan); }
.notice h1 + p { margin: 0 0 2.5rem; padding: 1rem 1.25rem; border: 1px solid var(--line); border-radius: 14px;
  background: rgba(255,255,255,0.025); font: 0.8125rem/2 var(--mono); color: var(--text-sec); }
.notice h1 + p strong { display: inline-block; min-width: 6.5em; font-weight: 400; font-size: 0.6875rem;
  letter-spacing: 1.6px; text-transform: uppercase; color: var(--text-ter); }
.table { margin: 1.25rem 0; overflow-x: auto; border: 1px solid var(--line); border-radius: 14px; background: rgba(255,255,255,0.02); }
table { width: 100%; border-collapse: collapse; font-size: 0.90625rem; line-height: 1.55; }
th { padding: 0.875rem 1rem; border-bottom: 1px solid var(--line-strong); text-align: left; white-space: nowrap;
  font: 400 0.6875rem/1.4 var(--mono); letter-spacing: 1.6px; text-transform: uppercase; color: var(--text-ter); }
td { min-width: 9rem; padding: 0.875rem 1rem; border-top: 1px solid var(--line); vertical-align: top; color: var(--text-sec); }
tbody tr:first-child td { border-top: 0; }
code { padding: 1px 6px; border: 1px solid var(--line); border-radius: 6px; background: var(--cyan-tint);
  font: 0.88em var(--mono); color: var(--text); }
footer { display: flex; flex-wrap: wrap; gap: 0.5rem 1.5rem; padding-top: 1.75rem; padding-bottom: 3rem;
  border-top: 1px solid var(--line); font: 0.75rem/1.8 var(--mono); letter-spacing: 1px; color: var(--text-ter); }
footer a { color: var(--text-ter); border-bottom-color: var(--line-strong); }
footer a:hover { color: var(--text); border-bottom-color: var(--text-ter); }
`;

/** The Twring logo from twring.com, inside the page so there is no other file to load. */
const LOGO =
  '<img width="38" height="21" alt="" src="data:image/webp;base64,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">';

/** A complete, script-free page. Everything interpolated into `body` must already be escaped. */
function page(title: string, eyebrow: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noarchive">
<meta name="theme-color" content="#000000">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<header class="top">
<a class="logo" href="https://twring.com/" aria-label="twring home">${LOGO}<span class="wordmark">twring</span></a>
</header>
<main>
<p class="eyebrow">${escapeHtml(eyebrow)}</p>
${body}</main>
<footer>
<span>Twring</span>
<a href="/privacy">Privacy</a>
<a href="/account-deletion">Delete your account</a>
<a href="https://twring.com/">twring.com</a>
</footer>
</body>
</html>
`;
}

/** The operator's name, linked to the page they gave when there is one. */
function operator(config: PublicPagesConfig): string {
  const name = escapeHtml(config.operatorName);
  return config.operatorUrl === undefined
    ? name
    : `<a href="${escapeHtml(config.operatorUrl)}">${name}</a>`;
}

function fill(html: string, config: PublicPagesConfig): string {
  // Function replacers: a string replacement would expand `$&`, `` $` `` and `$'` in config text.
  const name = operator(config);
  const contact = mailto(config.supportEmail);
  return html.replaceAll('{{OPERATOR}}', () => name).replaceAll('{{CONTACT_EMAIL}}', () => contact);
}

function mailto(email: string, subject?: string): string {
  const query = subject === undefined ? '' : `?subject=${encodeURIComponent(subject)}`;
  return `<a href="mailto:${escapeHtml(email)}${escapeHtml(query)}">${escapeHtml(email)}</a>`;
}

/** The privacy notice, generated from docs/PRIVACY.md at build time. */
export function privacyPage(config: PublicPagesConfig): string {
  // The notice's first paragraph (Operator, Contact, Effective) is styled as a box.
  const notice = `<div class="notice">\n${fill(PRIVACY_BODY_HTML, config)}</div>\n`;
  return page('Privacy notice | Twring', 'Legal', notice);
}

/** How to delete a Twring account, with or without the app (Google Play's web deletion link). */
export function accountDeletionPage(config: PublicPagesConfig): string {
  const email = mailto(config.supportEmail, 'Delete my Twring account');
  return page(
    'Delete your Twring account',
    'Your account',
    `<h1>Delete your Twring account</h1>
<p>Twring is run by ${operator(config)}. You can delete your account at any time, in the app or by email.</p>

<h2>In the app</h2>
<ol>
<li>Open Twring and go to <strong>Settings</strong>.</li>
<li>Choose <strong>Delete account</strong> and confirm.</li>
</ol>
<p>This happens straight away: Twring deletes your data, then your sign-in account, and signs you out.
If you signed in with Apple, Apple asks you to confirm first, and nothing is deleted if you close
Apple's screen. If deleting the sign-in account fails, the app says so and lets you try again.</p>
<p>To keep your account but remove everything else, choose <strong>Delete my data</strong> instead.
It deletes everything listed below except your sign-in account and your sign-up record, so you
keep your place.</p>

<h2>Without the app</h2>
<p>Email ${email} from the address you sign in with, with the subject <strong>Delete my Twring account</strong>.
We delete your account and data within 30 days and reply to confirm. We may ask you to confirm the
request from that address before deleting.</p>

<h2>What gets deleted</h2>
<ul>
<li>Your sign-in account: email address, sign-in times, and the name, account id and profile picture
link from Google or Apple. Twring also asks Apple to end its Sign in with Apple access.</li>
<li>Your sign-up record: account id, email address, and the time you joined.</li>
<li>Your agents, their settings, their encrypted keys, and their pictures.</li>
<li>Your chats: messages, photos and files, voice note transcripts, and any call transcripts you chose to keep.</li>
<li>Your call summaries, call ratings, and notes you sent from Settings.</li>
<li>Linked computers and connected AI apps, including apps you blocked.</li>
<li>Phones set up to ring: push tokens, notification keys, ring settings, and rings.</li>
<li>Private chat devices, approvals, and your recovery key backup.</li>
<li>Your own voice account keys, your language setting, and your speech counters.</li>
<li>Any call still in progress is ended.</li>
</ul>

<h2>What is kept, and for how long</h2>
<ul>
<li>Call and voice note audio: Twring never stores it. Deepgram turns it into text for each request,
and Twring asks Deepgram not to keep it to train its models.</li>
<li>Daily usage counters (calls and seconds per day): removed within 2 days.</li>
<li>If you deleted your account with an older version of the app, your sign-up record may still be
kept: email us and we remove it.</li>
<li>Emails already in our support inbox, such as call ratings and notes you sent: email us and we
delete them.</li>
<li>Server logs and crash reports, which carry ids and error codes but no transcripts, keys, or
email addresses: removed within 30 days.</li>
<li>Anything your own agent or a connected AI app kept from your chats or calls: their own policies apply.</li>
</ul>

<p><a href="/privacy">Read the full privacy notice</a>.</p>
`,
  );
}

/**
 * `GET /privacy` and `GET /account-deletion`: public, static, script-free pages for the Play
 * listing. No cookies; a strict CSP allows only the inline stylesheet.
 */
export function registerPublicPages(app: FastifyInstance, config: PublicPagesConfig): void {
  const pages: Record<string, string> = {
    '/privacy': privacyPage(config),
    '/account-deletion': accountDeletionPage(config),
  };
  for (const [path, html] of Object.entries(pages)) {
    app.get(path, (_request, reply) =>
      reply
        .header('content-type', 'text/html; charset=utf-8')
        .header(
          'content-security-policy',
          "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        )
        .header('x-content-type-options', 'nosniff')
        .header('referrer-policy', 'no-referrer')
        .header('cache-control', 'public, max-age=3600')
        .send(html),
    );
  }
}
