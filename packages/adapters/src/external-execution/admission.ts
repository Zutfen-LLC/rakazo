import { randomUUID } from "node:crypto";
import { DelegateExternalExecution } from "@rakazo/contracts";
import type { ExternalExecution } from "@rakazo/db";
import { Prisma, withTransactionRetry } from "@rakazo/db";
import { admissionGrant, assertActor, assertDelegationRun } from "./access.js";
import type { ExternalActor, ExternalExecutionDeps, Tx } from "./contracts.js";
import { digest, validateFixtureRequest } from "./contracts.js";
import { ExternalExecutionError } from "./errors.js";
import { createIntent } from "./intents.js";
import { assertRepeatHistory } from "./repeat-history.js";

export function receipt(execution: ExternalExecution, replay = false) {
  return {
    executionId: execution.id,
    invocationId: execution.operationKey,
    state: execution.state,
    outcomeVersion: execution.outcomeVersion,
    replay,
  };
}
export async function insertExecution(
  deps: ExternalExecutionDeps,
  tx: Tx,
  input: {
    actor: ExternalActor;
    request: unknown;
    ticketId?: string;
    predecessorId?: string;
    invocationId: string;
  },
) {
  const run = await assertActor(tx, input.actor);
  assertDelegationRun(run);
  const { grant, space } = await admissionGrant(tx, input.actor);
  const request = validateFixtureRequest(input.request);
  if (request.limits.maxDurationMs > grant.maxDurationMs)
    throw new ExternalExecutionError(
      "FORBIDDEN",
      "The request exceeds this bot's execution grant.",
    );
  let ownerBotId: string | null = input.actor.botId;
  if (input.ticketId) {
    const ticket = await tx.ticket.findFirst({
      where: { id: input.ticketId, spaceId: input.actor.spaceId },
    });
    if (!ticket || ticket.assigneeBotId !== input.actor.botId)
      throw new ExternalExecutionError(
        "FORBIDDEN",
        "Only the current ticket owner may delegate its work.",
      );
    ownerBotId = ticket.assigneeBotId;
  }
  if (input.predecessorId) {
    const predecessor = await tx.externalExecution.findFirst({
      where: { id: input.predecessorId, spaceId: input.actor.spaceId },
    });
    if (!predecessor)
      throw new ExternalExecutionError("CONFLICT", "The predecessor execution is unavailable.");
    await assertRepeatHistory(tx, predecessor);
  }
  const executionId = randomUUID();
  const attemptId = randomUUID();
  const deadline = new Date(Date.now() + request.limits.maxDurationMs);
  const adapterBinding =
    request.target === "native-runs"
      ? await deps.executor.prepare?.({
          tx,
          attemptId,
          executionId,
          actor: input.actor,
          grantGeneration: grant.generation,
          deadline,
          request,
        })
      : undefined;
  if (request.target === "native-runs" && !adapterBinding)
    throw new ExternalExecutionError("FORBIDDEN", "The requested execution target is disabled.");
  const execution = await tx.externalExecution.create({
    data: {
      id: executionId,
      spaceId: input.actor.spaceId,
      organizationId: space.organizationId,
      userId: input.actor.userId,
      initiatingBotId: input.actor.botId,
      originatingRunId: run.id,
      originatingThreadId: run.threadId,
      originatingTaskId: run.taskId,
      ticketId: input.ticketId,
      operationKey: input.invocationId,
      request: adapterBinding ? { ...request, adapterBinding } : request,
      requestDigest: digest(request),
      grantGeneration: grant.generation,
      deadline,
      predecessorId: input.predecessorId,
    },
  });
  await tx.externalExecutionRouting.create({
    data: { executionId: execution.id, spaceId: execution.spaceId, accountableBotId: ownerBotId },
  });
  await tx.externalExecutionAttempt.create({
    data: { id: attemptId, executionId: execution.id, spaceId: execution.spaceId },
  });
  const intent = await createIntent(
    deps,
    tx,
    {
      spaceId: execution.spaceId,
      executionId: execution.id,
      kind: "dispatch",
      correlation: `dispatch:${execution.id}`,
    },
    Math.max(0, execution.deadline.getTime() - Date.now()) + 5000,
  );
  return { execution, intent };
}

/** Dispatcher binding precedes every generic effect-cache read. The model supplies no invocation id. */
export async function admitExternalExecution(
  deps: ExternalExecutionDeps,
  actor: ExternalActor,
  toolCallId: string,
  value: unknown,
) {
  const parsed = DelegateExternalExecution.safeParse(value);
  if (!parsed.success || !toolCallId || toolCallId.length > 256)
    throw new ExternalExecutionError("BAD_REQUEST", "Invalid external execution call.");
  const input = parsed.data;
  const request = validateFixtureRequest(input.request);
  const callDigest = digest({ ...input, request });
  const run = await deps.prisma.run.findFirst({
    where: { id: actor.runId, spaceId: actor.spaceId },
  });
  if (!run) throw new ExternalExecutionError("NOT_FOUND", "Run unavailable.");
  const ownBot = await deps.prisma.bot.findUnique({
    where: { id: actor.botId },
    select: { thread: { select: { id: true } } },
  });
  const prior = input.repeat
    ? await deps.prisma.externalExecution.findFirst({
        where: { id: input.repeat.executionId, spaceId: actor.spaceId },
        select: { id: true, ticketId: true },
      })
    : null;
  const threads = [
    ...new Set([run.threadId, ...(ownBot?.thread ? [ownBot.thread.id] : [])]),
  ].sort();
  const tickets = [
    ...new Set([input.ticketId, prior?.ticketId].filter((id): id is string => Boolean(id))),
  ].sort();
  const committed = await withTransactionRetry(() =>
    deps.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM spaces WHERE id = ${actor.spaceId} FOR SHARE`;
        await deps.seam?.("admission_locked", actor.spaceId);
        for (const threadId of threads)
          await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR UPDATE`;
        for (const ticketId of tickets)
          await tx.$queryRaw`SELECT id FROM tickets WHERE id = ${ticketId} AND "spaceId" = ${actor.spaceId} FOR UPDATE`;
        if (prior) {
          await tx.$queryRaw`SELECT id FROM external_executions WHERE id = ${prior.id} FOR UPDATE`;
          await tx.$queryRaw`SELECT "executionId" FROM external_execution_routing WHERE "executionId" = ${prior.id} FOR UPDATE`;
        }
        await tx.$queryRaw`SELECT id FROM bots WHERE id = ${actor.botId} AND "spaceId" = ${actor.spaceId} FOR UPDATE`;
        assertDelegationRun(await assertActor(tx, actor));
        if (input.ticketId) {
          const ticket = await tx.ticket.findFirst({
            where: { id: input.ticketId, spaceId: actor.spaceId },
            select: { assigneeBotId: true },
          });
          if (ticket?.assigneeBotId !== actor.botId)
            throw new ExternalExecutionError(
              "FORBIDDEN",
              "Only the current ticket owner may delegate its work.",
            );
        }
        const bound = await tx.externalExecutionInvocation.findUnique({
          where: { runId_toolCallId: { runId: actor.runId, toolCallId } },
        });
        if (bound) {
          if (bound.requestDigest !== callDigest)
            throw new ExternalExecutionError(
              "CONFLICT",
              "Invocation payload conflicts with its receipt.",
              "external_invocation_conflict",
            );
          return {
            execution: await tx.externalExecution.findUniqueOrThrow({
              where: { id: bound.executionId },
            }),
            replay: true,
          };
        }
        await admissionGrant(tx, actor);
        if (input.repeat) {
          const predecessor = await tx.externalExecution.findFirst({
            where: { id: input.repeat.executionId, spaceId: actor.spaceId },
          });
          const route =
            predecessor &&
            (await tx.externalExecutionRouting.findUnique({
              where: { executionId: predecessor.id },
            }));
          const outcome =
            predecessor &&
            (await tx.externalExecutionOutcome.findUnique({
              where: {
                executionId_version: {
                  executionId: predecessor.id,
                  version: input.repeat.outcomeVersion,
                },
              },
            }));
          const ticketOwner = predecessor?.ticketId
            ? await tx.ticket.findFirst({
                where: { id: predecessor.ticketId, spaceId: actor.spaceId },
                select: { assigneeBotId: true },
              })
            : null;
          if (
            !predecessor ||
            predecessor.requestDigest !== digest(request) ||
            predecessor.ticketId !== (input.ticketId ?? null) ||
            (predecessor.ticketId ? ticketOwner?.assigneeBotId : route?.accountableBotId) !==
              actor.botId ||
            predecessor.outcomeVersion !== outcome?.version ||
            outcome.effectCertainty !== input.repeat.effectCertainty ||
            outcome.outcome === "unknown" ||
            !["confirmed", "none_verified"].includes(outcome.effectCertainty)
          )
            throw new ExternalExecutionError(
              "CONFLICT",
              "Repeat requires the current owner's verified effect disposition.",
            );
        } else {
          const scope = {
            spaceId: actor.spaceId,
            ...(input.ticketId ? {} : { initiatingBotId: actor.botId }),
            requestDigest: digest(request),
            ticketId: input.ticketId ?? null,
          };
          const orderBy = [{ createdAt: "desc" }, { id: "desc" }] as const;
          const unresolved = await tx.externalExecution.findFirst({
            where: { ...scope, OR: [{ outcomeVersion: 0 }, { state: "outcome_unknown" }] },
            orderBy: [...orderBy],
          });
          const existing =
            unresolved ??
            (await tx.externalExecution.findFirst({
              where: scope,
              orderBy: [...orderBy],
            }));
          if (existing) {
            await tx.externalExecutionInvocation.create({
              data: {
                spaceId: actor.spaceId,
                runId: actor.runId,
                toolCallId,
                requestDigest: callDigest,
                executionId: existing.id,
              },
            });
            return { execution: existing, replay: false, repeatRequired: true };
          }
        }
        const created = await insertExecution(deps, tx, {
          actor,
          request,
          ticketId: input.ticketId,
          predecessorId: input.repeat?.executionId,
          invocationId: randomUUID(),
        });
        await tx.externalExecutionInvocation.create({
          data: {
            id: created.execution.operationKey,
            spaceId: actor.spaceId,
            runId: actor.runId,
            toolCallId,
            requestDigest: callDigest,
            executionId: created.execution.id,
          },
        });
        return { ...created, replay: false };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
  );
  await deps.seam?.("intent_committed", committed.execution.id);
  return {
    ...receipt(committed.execution, committed.replay),
    repeatRequired: "repeatRequired" in committed && committed.repeatRequired,
    intentId: "intent" in committed ? committed.intent.id : undefined,
  };
}
