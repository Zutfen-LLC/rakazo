import {
  ExternalEffectCertainty,
  ExternalExecutionRequest,
  ExternalExecutionStatus,
} from "@rakazo/contracts";
import { readJsonColumn } from "@rakazo/db";
import { assertMember } from "./access.js";
import type { ExternalExecutionDeps } from "./contracts.js";
import { ExternalExecutionError } from "./errors.js";
import { readEvidence } from "./outcomes.js";

export async function readExternalExecution(
  deps: ExternalExecutionDeps,
  scope: { spaceId: string; userId: string; botId?: string },
  executionId: string,
) {
  return deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM spaces WHERE id = ${scope.spaceId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM space_members WHERE "spaceId" = ${scope.spaceId} AND "userId" = ${scope.userId} FOR SHARE`;
    const member = await assertMember(tx, { spaceId: scope.spaceId, userId: scope.userId });
    const located = await tx.externalExecution.findFirst({
      where: { id: executionId, spaceId: scope.spaceId },
      select: { ticketId: true },
    });
    if (!located) throw new ExternalExecutionError("NOT_FOUND", "Execution unavailable.");
    await deps.seam?.("status_located", executionId);
    if (located.ticketId)
      await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${located.ticketId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM external_executions WHERE id = ${executionId} FOR SHARE`;
    await tx.$queryRaw`SELECT "executionId" FROM external_execution_routing WHERE "executionId" = ${executionId} FOR SHARE`;
    const execution = await tx.externalExecution.findUniqueOrThrow({ where: { id: executionId } });
    const [route, attempt, policy, obligations, actions] = await Promise.all([
      tx.externalExecutionRouting.findUniqueOrThrow({ where: { executionId } }),
      tx.externalExecutionAttempt.findUniqueOrThrow({ where: { executionId } }),
      tx.externalExecutionPolicy.findUnique({ where: { spaceId: scope.spaceId } }),
      tx.externalExecutionObligation.findMany({
        where: { executionId },
        orderBy: { version: "desc" },
        take: 4,
      }),
      tx.externalExecutionAction.findMany({
        where: { executionId, state: { in: ["pending", "blocked"] } },
        orderBy: { createdAt: "desc" },
        take: 20,
      }),
    ]);
    const ticket = execution.ticketId
      ? await tx.ticket.findFirst({
          where: { id: execution.ticketId, spaceId: scope.spaceId },
          select: { assigneeBotId: true },
        })
      : null;
    const accountableBotId = execution.ticketId
      ? (ticket?.assigneeBotId ?? null)
      : route.accountableBotId;
    const currentActions = actions.filter(
      (action) =>
        !action.restricted &&
        action.routingGeneration === route.generation &&
        obligations.some(
          (obligation) =>
            obligation.activeSubjectKey === action.id &&
            obligation.version === execution.outcomeVersion &&
            !["decided", "superseded"].includes(obligation.state),
        ),
    );
    const readers = [
      accountableBotId,
      policy?.supervisorBotId,
      ...currentActions.map((action) => action.ownerBotId),
    ].filter((id): id is string => Boolean(id));
    const bots = await tx.bot.findMany({
      where: { id: { in: readers }, spaceId: scope.spaceId, archivedAt: null },
      select: { id: true, userId: true },
    });
    const authorized = scope.botId
      ? bots.some((bot) => bot.id === scope.botId && bot.userId === scope.userId)
      : member.role === "owner" || bots.some((bot) => bot.userId === scope.userId);
    const restricted = !authorized;
    const base = {
      executionId,
      state: execution.state,
      outcomeVersion: execution.outcomeVersion,
      effectCertainty: ExternalEffectCertainty.parse(attempt.effectCertainty),
      sendStarted: Boolean(attempt.sendStartedAt),
      routingGeneration: route.generation,
      accountableBotId,
      reviewState: obligations[0]?.state ?? "awaiting_evidence",
      restricted,
      nextAction:
        attempt.effectCertainty === "unknown"
          ? "inspect_or_reassign"
          : obligations[0]?.state === "blocked"
            ? "reassign_or_resume"
            : "review",
      lastObservedAt: (
        obligations[0]?.createdAt ??
        attempt.sendStartedAt ??
        execution.createdAt
      ).toISOString(),
    };
    if (restricted) return ExternalExecutionStatus.parse(base);
    const outcomes = await tx.externalExecutionOutcome.findMany({
      where: { executionId },
      orderBy: { version: "desc" },
      take: 4,
    });
    return ExternalExecutionStatus.parse({
      ...base,
      request: readJsonColumn(
        ExternalExecutionRequest,
        execution.request,
        { table: "external_executions", column: "request", id: executionId },
        "reject",
      ),
      outcomes: outcomes.map((outcome) => ({
        version: outcome.version,
        evidence: readEvidence(outcome),
      })),
      obligations: obligations.map(({ id, version, state, routingGeneration }) => ({
        id,
        version,
        state,
        routingGeneration,
      })),
      actions: currentActions.map(
        ({ id, kind, state, ownerBotId, ownerUserId, reason, restricted }) => ({
          id,
          kind,
          state,
          ownerBotId,
          ownerUserId,
          reason: restricted ? undefined : reason,
        }),
      ),
    });
  });
}

export async function ticketExternalStatus(
  prisma: ExternalExecutionDeps["prisma"],
  spaceId: string,
  ticketId: string,
) {
  const outstanding = await prisma.externalExecution.findMany({
    where: {
      spaceId,
      ticketId,
      OR: [
        { outcomeVersion: 0 },
        {
          obligations: {
            some: {
              activeSubjectKey: { not: null },
              state: { in: ["open", "blocked", "delegated"] },
            },
          },
        },
      ],
    },
    orderBy: { createdAt: "asc" },
    take: 8,
    select: { id: true, state: true, outcomeVersion: true },
  });
  const recent =
    outstanding.length < 8
      ? await prisma.externalExecution.findMany({
          where: { spaceId, ticketId, id: { notIn: outstanding.map((execution) => execution.id) } },
          orderBy: { createdAt: "desc" },
          take: 8 - outstanding.length,
          select: { id: true, state: true, outcomeVersion: true },
        })
      : [];
  const executions = [...outstanding, ...recent];
  const obligations = executions.length
    ? await prisma.externalExecutionObligation.findMany({
        where: {
          executionId: { in: executions.map((e) => e.id) },
          state: { in: ["open", "blocked", "delegated"] },
        },
        select: { executionId: true, state: true },
      })
    : [];
  return executions.map((execution) => ({
    executionId: execution.id,
    state: execution.state,
    outcomeVersion: execution.outcomeVersion,
    reviewState:
      obligations.find((o) => o.executionId === execution.id)?.state ??
      (execution.outcomeVersion ? "decided" : "awaiting_evidence"),
  }));
}
