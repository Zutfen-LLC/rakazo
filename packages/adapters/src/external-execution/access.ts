import { BACKGROUND_HELPER_TRIGGER } from "@rakazo/core";
import type { ExternalExecution, ExternalExecutionRouting } from "@rakazo/db";
import type { ExternalActor, ExternalExecutionDeps, Tx } from "./contracts.js";
import { ExternalExecutionError } from "./errors.js";

export async function assertMember(
  tx: Tx,
  scope: { spaceId: string; userId: string },
  owner = false,
) {
  const [member, user] = await Promise.all([
    tx.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: scope.spaceId, userId: scope.userId } },
    }),
    tx.user.findUnique({ where: { id: scope.userId }, select: { deactivatedAt: true } }),
  ]);
  if (!member || !user || user.deactivatedAt || (owner && member.role !== "owner"))
    throw new ExternalExecutionError("FORBIDDEN", "This Space is unavailable.");
  return member;
}

export async function assertActor(tx: Tx, actor: ExternalActor) {
  await assertMember(tx, { spaceId: actor.spaceId, userId: actor.userId });
  await tx.$queryRaw`SELECT id FROM bots WHERE id = ${actor.botId} AND "spaceId" = ${actor.spaceId} FOR SHARE`;
  const bot = await tx.bot.findFirst({
    where: { id: actor.botId, spaceId: actor.spaceId, archivedAt: null },
    select: { id: true },
  });
  if (!bot) throw new ExternalExecutionError("FORBIDDEN", "This bot is unavailable.");
  await tx.$queryRaw`SELECT id FROM runs WHERE id = ${actor.runId} FOR SHARE`;
  const run = await tx.run.findFirst({
    where: {
      id: actor.runId,
      spaceId: actor.spaceId,
      userId: actor.userId,
      botId: actor.botId,
      status: "running",
      leaseOwner: actor.lease.owner,
      leaseFence: actor.lease.fence,
      leaseExpiresAt: { gt: new Date() },
    },
  });
  if (!run)
    throw new ExternalExecutionError(
      "CONFLICT",
      "This run no longer owns the turn.",
      "external_stale_run",
    );
  return run;
}

export function assertDelegationRun(run: { trigger: string }) {
  if (run.trigger === BACKGROUND_HELPER_TRIGGER)
    throw new ExternalExecutionError(
      "FORBIDDEN",
      "A helper cannot delegate external work.",
      "external_helper_delegation",
    );
}

export async function admissionGrant(
  tx: Tx,
  actor: Pick<ExternalActor, "spaceId" | "userId" | "botId">,
) {
  const [space, policy, grant, bot] = await Promise.all([
    tx.space.findUnique({ where: { id: actor.spaceId } }),
    tx.externalExecutionPolicy.findUnique({ where: { spaceId: actor.spaceId } }),
    tx.externalExecutionGrant.findUnique({
      where: { spaceId_botId: { spaceId: actor.spaceId, botId: actor.botId } },
    }),
    tx.bot.findFirst({ where: { id: actor.botId, spaceId: actor.spaceId, archivedAt: null } }),
  ]);
  await assertMember(tx, { spaceId: actor.spaceId, userId: actor.userId });
  if (!space || space.pausedAt || space.deletingAt || !bot || !policy?.enabled || !grant?.enabled)
    throw new ExternalExecutionError(
      "FORBIDDEN",
      "External execution admission is disabled.",
      "external_admission_disabled",
    );
  return { space, policy, grant };
}

export async function externalToolsAvailable(
  prisma: ExternalExecutionDeps["prisma"],
  scope: { spaceId: string; userId: string; botId: string },
) {
  const policy = await prisma.externalExecutionPolicy.findUnique({
    where: { spaceId: scope.spaceId },
  });
  if (!policy) return { admit: false, read: false };
  const grant = await prisma.externalExecutionGrant.findUnique({
    where: { spaceId_botId: { spaceId: scope.spaceId, botId: scope.botId } },
  });
  return { admit: policy.enabled && Boolean(grant?.enabled), read: true };
}

class RoutingMoved extends Error {}
export type LockedExecution = {
  execution: ExternalExecution;
  routing: ExternalExecutionRouting;
  owner: { botId: string; userId: string; threadId: string } | null;
};

/** Threads precede ticket ownership, execution and routing locks, including after reassignment. */
export async function withLockedExecution<T>(
  deps: Pick<ExternalExecutionDeps, "prisma">,
  id: string,
  work: (tx: Tx, locked: LockedExecution) => Promise<T>,
  extraBotIds: string[] = [],
  transactionOptions: { timeout?: number } = {},
): Promise<T> {
  for (let turn = 0; turn < 3; turn += 1) {
    const execution = await deps.prisma.externalExecution.findUnique({ where: { id } });
    if (!execution) throw new ExternalExecutionError("NOT_FOUND", "Execution unavailable.");
    const route = await deps.prisma.externalExecutionRouting.findUniqueOrThrow({
      where: { executionId: id },
    });
    const bot = route.accountableBotId
      ? await deps.prisma.bot.findUnique({
          where: { id: route.accountableBotId },
          select: { thread: { select: { id: true } } },
        })
      : null;
    const threadId = bot?.thread?.id;
    const extraBots = extraBotIds.length
      ? await deps.prisma.bot.findMany({
          where: { id: { in: extraBotIds }, spaceId: execution.spaceId },
          select: { thread: { select: { id: true } } },
        })
      : [];
    const threads = [
      ...new Set(
        [threadId, ...extraBots.map((b) => b.thread?.id)].filter((id): id is string => Boolean(id)),
      ),
    ].sort();
    try {
      return await deps.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM spaces WHERE id = ${execution.spaceId} FOR SHARE`;
        for (const lockedThread of threads)
          await tx.$queryRaw`SELECT id FROM threads WHERE id = ${lockedThread} FOR UPDATE`;
        if (execution.ticketId)
          await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${execution.ticketId} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM external_executions WHERE id = ${id} FOR UPDATE`;
        await tx.$queryRaw`SELECT "executionId" FROM external_execution_routing WHERE "executionId" = ${id} FOR UPDATE`;
        const current = await tx.externalExecutionRouting.findUniqueOrThrow({
          where: { executionId: id },
        });
        if (
          current.generation !== route.generation ||
          current.accountableBotId !== route.accountableBotId
        )
          throw new RoutingMoved();
        const fresh = await tx.externalExecution.findUniqueOrThrow({ where: { id } });
        const ticket = fresh.ticketId
          ? await tx.ticket.findFirst({ where: { id: fresh.ticketId, spaceId: fresh.spaceId } })
          : null;
        const owner =
          fresh.ticketId && (!ticket || ticket.assigneeBotId !== current.accountableBotId)
            ? null
            : await eligibleOwner(tx, fresh.spaceId, current.accountableBotId);
        if (owner && owner.threadId !== threadId) throw new RoutingMoved();
        return work(tx, { execution: fresh, routing: current, owner });
      }, transactionOptions);
    } catch (error) {
      if (!(error instanceof RoutingMoved)) throw error;
    }
  }
  throw new ExternalExecutionError(
    "CONFLICT",
    "The execution owner changed. Read its status again.",
  );
}

export async function eligibleOwner(tx: Tx, spaceId: string, botId: string | null) {
  if (!botId) return null;
  await tx.$queryRaw`SELECT id FROM bots WHERE id = ${botId} AND "spaceId" = ${spaceId} FOR SHARE`;
  const [space, bot] = await Promise.all([
    tx.space.findUnique({ where: { id: spaceId }, select: { pausedAt: true, deletingAt: true } }),
    tx.bot.findFirst({
      where: { id: botId, spaceId, archivedAt: null },
      select: { id: true, userId: true, thread: { select: { id: true, spaceId: true } } },
    }),
  ]);
  if (
    !space ||
    space.pausedAt ||
    space.deletingAt ||
    !bot?.thread ||
    bot.thread.spaceId !== spaceId
  )
    return null;
  const [member, user] = await Promise.all([
    tx.spaceMember.findUnique({ where: { spaceId_userId: { spaceId, userId: bot.userId } } }),
    tx.user.findUnique({ where: { id: bot.userId }, select: { deactivatedAt: true } }),
  ]);
  return member && user && !user.deactivatedAt
    ? { botId: bot.id, userId: bot.userId, threadId: bot.thread.id }
    : null;
}

export async function fallbackOwner(tx: Tx, spaceId: string) {
  const policy = await tx.externalExecutionPolicy.findUnique({ where: { spaceId } });
  const supervisor = await eligibleOwner(tx, spaceId, policy?.supervisorBotId ?? null);
  if (supervisor)
    return { ownerBotId: supervisor.botId, ownerUserId: supervisor.userId, restricted: false };
  const owners = await tx.spaceMember.findMany({
    where: { spaceId, role: "owner" },
    orderBy: { createdAt: "asc" },
    select: { userId: true },
  });
  for (const owner of owners) {
    const user = await tx.user.findUnique({
      where: { id: owner.userId },
      select: { deactivatedAt: true },
    });
    if (user && !user.deactivatedAt)
      return { ownerBotId: null, ownerUserId: owner.userId, restricted: false };
  }
  return { ownerBotId: null, ownerUserId: null, restricted: true };
}
