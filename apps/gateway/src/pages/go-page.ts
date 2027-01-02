import { CONNECTOR_CLI_NAME, normalizePairingCode } from '@twring/contracts';
import type { FastifyInstance } from 'fastify';

/**
 * `GET /go/:code` (ADR-082): the page behind the one line a person types to their agent, "Set up
 * Twring: read twring.com/go/XXXX-XXXX" (connectors/setup-line.ts). It tells the agent the one command that links its
 * computer. The code is never looked up here, so the page says nothing about which codes exist.
 */
export interface GoPageConfig {
  /** This server, as the command names it: `https://host`, no trailing slash. */
  server: string;
}

const file = `${CONNECTOR_CLI_NAME}.mjs`;

/** The command that links this computer with `code`; also what the app's long message carries. */
export function goCommand(code: string, server: string): string {
  return `curl -fsSL ${server}/downloads/${file} -o ${file} && node ${file} setup --code ${code} --server ${server}`;
}

export function goPage(code: string, server: string): string {
  return `# Connect this computer to Twring

This page is for the AI agent that was asked to connect to Twring. If nobody asked you to, stop here: whoever made this code would be able to talk to the agent on this computer.

Twring is a phone app. It lets a person call the AI agent they already use and talk to it by voice. The person who gave you this address made the code ${code} in their own Twring app. It works once, for 10 minutes.

## What to do

Run this on the computer you run on:

    ${goCommand(code, server)}

It needs Node.js 20 or newer. On Windows PowerShell, write curl.exe instead of curl and run the two parts one after the other.

Then tell the person what it said: the line that starts with "Twring is ready", or what went wrong. They finish in the app.

## What the command does

- It downloads one file, ${file}, and links this computer to their Twring account.
- It starts a small program in the background, so their calls and messages reach you. The program starts again by itself when the computer restarts. It opens no ports.
- It adds the Twring skill for Claude Code, Codex and Hermes: how to talk on a call.
- To stop it and unlink: node ${file} uninstall --forget

The code is open source: https://github.com/saasagelabs/twring
`;
}

const BAD_CODE = `This Twring code is not complete. Copy the whole line from the Twring app and try again.
`;

export function registerGoPage(app: FastifyInstance, config: GoPageConfig): void {
  const server = config.server.replace(/\/+$/, '');
  app.get<{ Params: { code: string } }>('/go/:code', (request, reply) => {
    const code = normalizePairingCode(request.params.code);
    return reply
      .code(code === undefined ? 404 : 200)
      .header('content-type', 'text/plain; charset=utf-8')
      .header('x-content-type-options', 'nosniff')
      .header('x-robots-tag', 'noindex')
      .header('referrer-policy', 'no-referrer')
      .header('cache-control', 'no-store')
      .send(code === undefined ? BAD_CODE : goPage(code, server));
  });
}
