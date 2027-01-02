import {
  agentIdSchema,
  planRingRequestSchema,
  type ErrorCode,
  type ErrorResponse,
  type PlannedRingResponse,
  type PlanRingResponse,
} from '@twring/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { devUserResolver, type UserResolver } from '../auth';
import { FixedWindowLimiter, rateKey } from '../rate-limit';
import type { AgentRecord, AgentRepository } from '../store/repositories';

import type { PlannedRings, PlanRefusal } from './planned';

const REFUSALS: Record<PlanRefusal, [number, ErrorCode, string]> = {
  bad_time: [400, 'bad_request', 'Pick a time between 5 minutes and 48 hours from now.'],
  quiet_hours: [
    409,
    'owner_unavailable',
    'That time is inside your quiet hours. Pick another time.',
  ],
  unavailable: [
    409,
    'planned_ring_unavailable',
    "This agent can't ring you at a time you pick right now.",
  ],
  limit: [409, 'planned_ring_limit', 'You already have 5 calls planned. Cancel one first.'],
};

function sendError(
  reply: FastifyReply,
  status: number,
  code: ErrorCode,
  message: string,
): FastifyReply {
  const body: ErrorResponse = { error: { code, message, request_id: reply.request.id } };
  return reply.code(status).send(body);
}

/**
 * "Ring me tomorrow" (ADR-081): the one ring a person has planned with an agent. Owner-scoped:
 * another person's agent is the same 404 as one that does not exist. Mounted only with
 * `PLANNED_RINGS_ENABLED`, so without it an app gets a 404 and shows nothing of this.
 */
export function registerPlannedRingRoutes(
  app: FastifyInstance,
  options: {
    planned: PlannedRings;
    /** The agents this person may see; on a self-hosted server also ones shared with them. */
    agents: Pick<AgentRepository, 'get'>;
    writeRatePerMinute: number;
    /** Unlimited when unset. */
    readRatePerMinute?: number;
    userFor?: UserResolver;
  },
): void {
  const { planned } = options;
  const userFor = options.userFor ?? devUserResolver;
  const writes = new FixedWindowLimiter(options.writeRatePerMinute, 60_000);
  const reads =
    options.readRatePerMinute === undefined
      ? undefined
      : new FixedWindowLimiter(options.readRatePerMinute, 60_000);
  const path = '/v1/agents/:agentId/planned-ring';
  type Params = { Params: { agentId: string } };

  /** The agent, or undefined once a 404 or 429 was sent. */
  const agentFor = async (
    request: FastifyRequest<Params>,
    reply: FastifyReply,
    limiter: FixedWindowLimiter | undefined,
  ): Promise<AgentRecord | undefined> => {
    if (limiter !== undefined && !limiter.tryAcquire(rateKey(request, userFor))) {
      sendError(reply, 429, 'rate_limited', 'Too many requests. Wait a minute and try again.');
      return undefined;
    }
    const { agentId } = request.params;
    const record = agentIdSchema.safeParse(agentId).success
      ? await options.agents.get(userFor(request), agentId)
      : undefined;
    if (record === undefined) sendError(reply, 404, 'not_found', 'No such agent.');
    return record;
  };

  app.get<Params>(path, async (request, reply): Promise<PlannedRingResponse | FastifyReply> => {
    const record = await agentFor(request, reply, reads);
    return record === undefined ? reply : planned.view(userFor(request), record);
  });

  app.put<Params>(path, async (request, reply): Promise<PlanRingResponse | FastifyReply> => {
    const record = await agentFor(request, reply, writes);
    if (record === undefined) return reply;
    const body = planRingRequestSchema.safeParse(request.body);
    if (!body.success) return sendError(reply, 400, 'bad_request', 'The time is not valid.');
    const result = await planned.plan(userFor(request), record, new Date(body.data.due_at));
    return 'refused' in result ? sendError(reply, ...REFUSALS[result.refused]) : result;
  });

  app.delete<Params>(path, async (request, reply): Promise<FastifyReply> => {
    const record = await agentFor(request, reply, writes);
    if (record === undefined) return reply;
    // Nothing planned is a success too.
    await planned.cancel(userFor(request), record.id, 'owner');
    return reply.code(204).send();
  });
}
