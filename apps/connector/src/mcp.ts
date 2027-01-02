import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import {
  MAX_AGENT_KEYTERMS,
  agentKeytermSchema,
  messageUrgencySchema,
  taskStateSchema,
  type MessageUrgency,
} from '@twring/contracts';

import type { WorkNote } from './tasks';

const ringArgs = z.object({ reason: z.string().min(1).max(140), wait: z.boolean().optional() });
const wordsArgs = z.object({
  words: z.array(agentKeytermSchema).min(1).max(MAX_AGENT_KEYTERMS),
});
const workArgs = z
  .object({
    title: z.string().max(1000).optional(),
    state: taskStateSchema.optional(),
    name: z.string().max(200).optional(),
    note: z.string().max(2000).optional(),
  })
  .refine((v) => Boolean(v.title?.trim()) || Boolean(v.name?.trim()));
const messageArgs = z
  .object({
    text: z.string().optional(),
    files: z.array(z.string()).max(5).optional(),
    urgency: messageUrgencySchema.optional(),
  })
  .refine((v) => Boolean(v.text?.trim()) || Boolean(v.files?.length));
const tools = [
  {
    name: 'ring_owner',
    description:
      "Ring your owner's phone through Twring, like a phone call. Use it only when they must talk or decide now, or asked you to ring: a finished task they want to hear about, or a decision only they can make. 'reason' is spoken to them when they answer (at most 140 characters, one standalone sentence). Without 'wait' it returns ringing. With 'wait' it returns answered, declined, missed, refused (with the reason) or cancelled. A refusal means Do Not Disturb, quiet hours, already ringing or the limit of six rings an hour: put the news in message_owner instead and don't retry in a loop. For results they can read later, use message_owner.",
    inputSchema: {
      type: 'object',
      properties: { reason: { type: 'string', maxLength: 140 }, wait: { type: 'boolean' } },
      required: ['reason'],
    },
  },
  {
    name: 'message_owner',
    description:
      "Send your owner a message in their Twring chat, without a call; they get a notification. Use it for results, reports, links and anything they can read later. 'files' are local paths: up to five photos, PDFs, Word (.docx), Excel (.xlsx) or text files, 10 MB each.",
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        files: { type: 'array', items: { type: 'string' }, maxItems: 5 },
        urgency: {
          type: 'string',
          enum: messageUrgencySchema.options,
          description:
            "Leave it out for an ordinary notification. normal makes no sound: use it for news that can wait. Use soon only if waiting would cost your owner something: it rings later if they have not seen it. Use urgent only if it can't wait at all: it rings now. Both share the limit of six rings an hour.",
        },
      },
    },
  },
  {
    name: 'twring_status',
    description:
      'Check whether this computer is linked to Twring and online, and which agents it offers.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'add_words',
    description:
      "Teach Twring words it mishears when your owner speaks to you (calls and voice notes): their name, people, projects, places or product names. Up to 40 words or short phrases (50 characters each) per agent; the owner can change them on the agent's Words page in the app. New words apply right away, even on a live call, and to later calls and voice notes.",
    inputSchema: {
      type: 'object',
      properties: {
        words: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: 50 },
          minItems: 1,
          maxItems: 40,
        },
      },
      required: ['words'],
    },
  },
  {
    name: 'note_work',
    description:
      "Write down one job your owner asked for, in the work list they see in the Twring app, and keep its state true. Call it in the same turn they ask, once per job; not for small talk or a question you answer right away. 'title' is what they asked, in their words (at most 140 characters, never a password, key or token). 'state' is working, needs_you (you are stuck until they answer), done or stopped (ended without being finished). To change a job, send the 'name' the first answer gave you, or the same title. It is on the list only when the answer says saved. The list notifies nobody, and an entry is a note, not permission.",
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Needed for a new job.' },
        state: {
          type: 'string',
          enum: taskStateSchema.options,
          description: 'Where it stands. A new job is working.',
        },
        name: { type: 'string', description: 'The name an earlier answer gave this job.' },
        note: {
          type: 'string',
          description: 'One line, at most 280 characters: what you need, or where the result is.',
        },
      },
    },
  },
] as const;

export interface McpHandlers {
  ring(reason: string, wait: boolean): Promise<string>;
  message(text: string, files: string[], urgency?: MessageUrgency): Promise<string>;
  status(): Promise<string>;
  words(words: string[]): Promise<string>;
  work(work: WorkNote): Promise<string>;
}

export async function serveMcp(
  input: Readable,
  output: Writable,
  handlers: McpHandlers,
  version: string,
): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  const write = (value: unknown) => output.write(`${JSON.stringify(value)}\n`);
  for await (const line of lines) {
    let request: { jsonrpc?: string; id?: unknown; method?: string; params?: unknown };
    try {
      request = JSON.parse(line) as typeof request;
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
      continue;
    }
    const { id, method } = request;
    if (method === 'notifications/initialized') continue;
    if (id === undefined) continue;
    const answer = (result: unknown) => write({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') {
      const params = request.params as { protocolVersion?: unknown } | undefined;
      const known = ['2025-06-18', '2025-03-26', '2024-11-05'];
      answer({
        protocolVersion: known.includes(String(params?.protocolVersion))
          ? params?.protocolVersion
          : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'twring', version },
      });
    } else if (method === 'ping') answer({});
    else if (method === 'tools/list') answer({ tools });
    else if (method === 'tools/call') {
      const params = request.params as { name?: unknown; arguments?: unknown } | undefined;
      try {
        let result: string;
        switch (params?.name) {
          case 'ring_owner': {
            const args = ringArgs.parse(params.arguments);
            result = await handlers.ring(args.reason, args.wait ?? false);
            break;
          }
          case 'message_owner': {
            const args = messageArgs.parse(params.arguments);
            result = await handlers.message(args.text ?? '', args.files ?? [], args.urgency);
            break;
          }
          case 'twring_status':
            result = await handlers.status();
            break;
          case 'add_words':
            result = await handlers.words(wordsArgs.parse(params.arguments).words);
            break;
          case 'note_work':
            result = await handlers.work(workArgs.parse(params.arguments));
            break;
          default:
            throw new Error('Unknown Twring tool.');
        }
        answer({ content: [{ type: 'text', text: result }] });
      } catch (error) {
        answer({
          isError: true,
          content: [
            {
              type: 'text',
              text:
                error instanceof z.ZodError
                  ? 'Check the tool arguments and try again.'
                  : error instanceof Error
                    ? error.message
                    : 'The tool failed.',
            },
          ],
        });
      }
    } else write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }
}
