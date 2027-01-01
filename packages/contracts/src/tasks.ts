import { z } from 'zod';

import { agentIdSchema } from './agents';
import { callIdSchema } from './calls';
import { localAgentIdSchema } from './connectors';
import { sanitizeRingText } from './ring';
import { threadMessageIdSchema } from './threads';

/**
 * The work list (ADR-064). An agent on the owner's computer writes down what it was asked to do and
 * keeps its state true; Twring stores and shows it. Twring never creates, completes or stops a
 * task. The owner can only take one off the list.
 */

/** Tasks kept per agent. A new one past this pushes out the oldest finished (not open) one. */
export const MAX_TASKS_PER_AGENT = 50;
/** Open tasks per agent (`isOpenTask`). One more is refused (409 `tasks_full`). */
export const MAX_OPEN_TASKS_PER_AGENT = 20;
/** Both text limits count UTF-16 units (JavaScript's `length`), so most emoji count as two. */
export const MAX_TASK_TITLE_CHARS = 140;
export const MAX_TASK_NOTE_CHARS = 280;
/** A done or stopped task goes this long after its last update. */
export const TASK_DONE_TTL_MS = 7 * 24 * 60 * 60_000;
/** Any task goes this long after its last update; so does the memory of a removed one. */
export const TASK_TTL_MS = 30 * 24 * 60 * 60_000;
/** An update that changes nothing moves an open task's `updated_at` at most this often. */
export const TASK_ALIVE_MS = 5 * 60_000;

/**
 * The server takes tasks an agent writes in its reply (ADR-084), sent on by the connector with
 * `POST /v1/connectors/tasks`. Without it the connector does not tell its agents about the line.
 */
export const WORK_LINE_FEATURE = 'work_line';
/**
 * From the server: it gives an agent the jobs a call left open, once, after the call (ADR-084). From
 * a computer: it says `busy` in `session.ready` while a turn from before still runs; only such a
 * computer is given them.
 */
export const AFTER_CALL_JOBS_FEATURE = 'after_call_jobs';

/** Made by the server: `tsk_` + 20 random base32 characters. */
export const taskIdSchema = z.string().regex(/^tsk_[a-z2-7]{20}$/);
/** The agent's own name for a task, one per agent. The phone never sees it. */
export const taskKeySchema = z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/);
/** `stopped` is work the agent ended without finishing it. */
export const taskStateSchema = z.enum(['working', 'needs_you', 'done', 'stopped']);
export type TaskState = z.infer<typeof taskStateSchema>;
/** Whether the agent still has the work in hand. */
export const isOpenTask = (state: TaskState) => state === 'working' || state === 'needs_you';

/** Plain text on one line, never drawn as markdown, HTML or a link. */
const title = z
  .string()
  .max(1000)
  .transform(sanitizeRingText)
  .pipe(z.string().min(1).max(MAX_TASK_TITLE_CHARS));
const note = z
  .string()
  .max(2000)
  .transform(sanitizeRingText)
  .pipe(z.string().max(MAX_TASK_NOTE_CHARS));

/**
 * `POST /v1/connectors/tasks`: saves the task with this `key`, or updates it. A field left out keeps
 * its value, with two exceptions: a new task is `working`, and a new `state` without a `note` drops
 * the old note, which was about the old state. An empty `note` drops it too. A key that is not on
 * the list needs a `title` (404 `task_not_found` without one).
 */
export const connectorTaskUpsertSchema = z
  .object({
    local_agent: localAgentIdSchema,
    key: taskKeySchema,
    title: title.optional(),
    state: taskStateSchema.optional(),
    note: note.optional(),
    /**
     * Where the owner asked: `session.hello.call_id`, which is the call's id on a call and the
     * owner's message id on a typed turn. Kept only when it is this owner's call or message with
     * this agent; anything else is dropped and the task is saved without it. It is taken when the
     * task is new or a finished one is opened again, not on later updates.
     */
    source: z.string().max(200).optional(),
    /**
     * Puts a task the owner removed back on the list, as a new one: only with a `title` and an open
     * `state`. Meant for when the owner asks for that work again, never for routine updates. It
     * changes nothing for a task that was not removed.
     */
    reopen: z.boolean().optional(),
  })
  .strict();
export type ConnectorTaskUpsert = z.infer<typeof connectorTaskUpsertSchema>;

/** 201 when `created`, else 200. */
export const connectorTaskSavedSchema = z.object({
  key: taskKeySchema,
  /** The state on the list now (for a removed task, the one it had when it was removed). */
  state: taskStateSchema,
  created: z.boolean(),
  /**
   * The owner took this task off the list, so nothing was saved. Only `reopen: true` with a `title`
   * and `state` `working` or `needs_you` puts it back; no other update does.
   */
  removed: z.literal(true).optional(),
});
export type ConnectorTaskSaved = z.infer<typeof connectorTaskSavedSchema>;

/** `GET /v1/connectors/tasks?local_agent=` */
export const connectorTaskQuerySchema = z.object({ local_agent: localAgentIdSchema }).strict();
/** The agent's open tasks, newest update first. */
export const connectorTaskListSchema = z.object({
  tasks: z.array(
    z.object({
      key: taskKeySchema,
      title: z.string().max(MAX_TASK_TITLE_CHARS),
      state: taskStateSchema,
      note: z.string().max(MAX_TASK_NOTE_CHARS).optional(),
      updated_at: z.iso.datetime(),
    }),
  ),
});
export type ConnectorTaskList = z.infer<typeof connectorTaskListSchema>;

/** What started a task. Absent when it is not known, or the message was deleted. */
export const taskSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('call'),
    call_id: callIdSchema,
    /** The call's card in the chat. Absent while the call goes on, or if the card was deleted. */
    message_id: threadMessageIdSchema.optional(),
  }),
  z.object({ kind: z.literal('message'), message_id: threadMessageIdSchema }),
]);
export type TaskSource = z.infer<typeof taskSourceSchema>;

export const taskSchema = z.object({
  id: taskIdSchema,
  agent_id: agentIdSchema,
  title: z.string().min(1).max(MAX_TASK_TITLE_CHARS),
  state: taskStateSchema,
  note: z.string().max(MAX_TASK_NOTE_CHARS).optional(),
  source: taskSourceSchema.optional(),
  created_at: z.iso.datetime(),
  /**
   * When the agent last said anything about the task, to within TASK_ALIVE_MS. A change moves it at
   * once. An update that changes nothing writes nothing and tells no phone while `updated_at` is
   * newer than that; once it is older, and the task is open, that update moves it (and tells
   * the phones), because the agent did just say it is still on it.
   */
  updated_at: z.iso.datetime(),
});
export type Task = z.infer<typeof taskSchema>;

/**
 * `GET /v1/agents/:agentId/tasks`: newest update first. Always empty for a private chat. Tasks are
 * read one by one and one this version cannot read is left out, so a state or shape added later
 * hides that task in an app from before it and never breaks the list. Unknown fields are ignored.
 */
export const taskListResponseSchema = z.object({
  tasks: z.array(z.unknown()).transform((tasks) =>
    tasks.flatMap((task) => {
      const parsed = taskSchema.safeParse(task);
      return parsed.success ? [parsed.data] : [];
    }),
  ),
});
export type TaskListResponse = z.infer<typeof taskListResponseSchema>;
