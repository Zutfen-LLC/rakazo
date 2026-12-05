import {
  createExternalExecutionExecutor,
  createExternalExecutionService,
  ticketExternalStatus,
} from "@rakazo/adapters";
import { ClientError } from "@rakazo/core";
import type { RouterContext } from "./context.js";

export function externalExecutionRoutes({ deps, authed }: RouterContext) {
  const service =
    deps.externalExecutions ??
    createExternalExecutionService({
      prisma: deps.prisma,
      jobs: deps.jobs,
      events: deps.events,
      executor: createExternalExecutionExecutor({ prisma: deps.prisma }),
    });
  return {
    externalExecutions: {
      outstanding: authed.externalExecutions.outstanding.handler(({ context, input }) =>
        service.outstanding(context.actor, input),
      ),
      status: authed.externalExecutions.status.handler(({ context, input }) =>
        service.status(context.actor, input.executionId),
      ),
      forTicket: authed.externalExecutions.forTicket.handler(async ({ context, input }) => {
        const ticket = await deps.prisma.ticket.findFirst({
          where: { id: input.ticketId, spaceId: context.actor.spaceId },
          select: { id: true },
        });
        if (!ticket) throw new ClientError("NOT_FOUND", "Ticket unavailable.");
        return ticketExternalStatus(deps.prisma, context.actor.spaceId, ticket.id);
      }),
      configure: authed.externalExecutions.configure.handler(async ({ context, input }) => {
        await service.configure(context.actor, input);
        return { configured: true };
      }),
      grant: authed.externalExecutions.grant.handler(async ({ context, input }) => {
        await service.grant(context.actor, input.botId, input.enabled, input.maxDurationMs);
        return { configured: true };
      }),
      reassign: authed.externalExecutions.reassign.handler(({ context, input }) =>
        service.reassign(context.actor, input.executionId, input.botId),
      ),
    },
  };
}
