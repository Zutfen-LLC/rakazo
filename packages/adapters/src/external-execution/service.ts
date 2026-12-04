import { RetryJobLaterError } from "@rakazo/adapter-kit";
import { ExternalExecutionConfiguration } from "@rakazo/contracts";
import {
  JsonColumnMismatchError,
  LeaseHeldError,
  reportJsonColumnOnce,
  runAsSystem,
  withLease,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import {
  assertActor,
  assertMember,
  eligibleOwner,
  externalToolsAvailable,
  withLockedExecution,
} from "./access.js";
import { admitExternalExecution } from "./admission.js";
import { advanceExternalReview } from "./continuation.js";
import type { ExternalActor, ExternalExecutionDeps } from "./contracts.js";
import { EXTERNAL_LEASE_MS } from "./contracts.js";
import { decideExternalExecution } from "./decisions.js";
import { dispatchExternalIntent } from "./dispatch.js";
import { ExternalExecutionError } from "./errors.js";
import { createIntent, externalIntentJob } from "./intents.js";
import { externalReviewCanClaim } from "./run-ownership.js";
import { readExternalExecution } from "./status.js";

export function createExternalExecutionService(deps: ExternalExecutionDeps) {
  const signalChange = (spaceId: string) =>
    bestEffort(
      "external execution status signal",
      deps.events?.publishSpaceChange?.(spaceId, "runs") ?? Promise.resolve(),
    );
  const start = (intentId: string) => {
    void bestEffort(
      "advance external execution",
      work(intentId).catch(async (error) => {
        await deps.jobs.enqueue(
          externalIntentJob(intentId, error instanceof RetryJobLaterError ? error.delayMs : 0),
        );
        if (!(error instanceof RetryJobLaterError)) throw error;
      }),
    );
  };

  async function work(intentId: string): Promise<void> {
    // A revoked or departed principal cannot strand custody. The bypass is limited to this persisted intent.
    await runAsSystem(
      "reconcile one scoped external execution intent, including revoked ownership",
      async () => {
        const intent = await deps.prisma.externalExecutionIntent.findUnique({
          where: { id: intentId },
        });
        if (!intent || intent.state === "completed") return;
        let follow: string[] = [];
        let unresolved = false;
        try {
          await withLease(
            deps.prisma,
            `external-execution:${intent.executionId}`,
            { ttlMs: deps.leaseMs ?? EXTERNAL_LEASE_MS },
            async (lease) => {
              if (intent.kind === "dispatch" || intent.kind === "stop") {
                const result = await dispatchExternalIntent(
                  deps,
                  intentId,
                  intent.executionId,
                  lease,
                  intent.kind === "stop",
                );
                if (Array.isArray(result)) follow = result;
                else {
                  follow = result.next;
                  unresolved = result.unresolved;
                }
              } else {
                const runId = await advanceExternalReview(
                  deps,
                  intentId,
                  intent.executionId,
                  lease,
                );
                if (runId) {
                  await deps.seam?.("pre_wake", intent.executionId);
                  await wakeRun(deps.jobs, runId);
                }
              }
            },
          );
        } catch (error) {
          if (error instanceof LeaseHeldError)
            throw new RetryJobLaterError(deps.leaseMs ?? EXTERNAL_LEASE_MS);
          throw error;
        }
        await signalChange(intent.spaceId);
        for (const next of follow) start(next);
        if (unresolved) throw new RetryJobLaterError(30_000);
      },
    );
  }
  async function admit(actor: ExternalActor, toolCallId: string, input: unknown) {
    const result = await admitExternalExecution(deps, actor, toolCallId, input);
    if (result.intentId) start(result.intentId);
    await signalChange(actor.spaceId);
    const { intentId: _intentId, ...receipt } = result;
    return receipt;
  }
  async function decide(actor: ExternalActor, toolCallId: string, input: unknown) {
    const result = await decideExternalExecution(deps, actor, toolCallId, input);
    for (const id of result.intentIds) start(id);
    await signalChange(actor.spaceId);
    const { intentIds: _intentIds, ...decision } = result;
    return decision;
  }
  async function reconcile() {
    const batch = await runAsSystem("discover outstanding external execution intents", () =>
      deps.prisma.externalExecutionIntent.findMany({
        where: { state: "pending" },
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        take: 32,
      }),
    );
    await Promise.all(
      batch.map(async (intent) => {
        try {
          await work(intent.id);
        } catch (error) {
          if (error instanceof RetryJobLaterError)
            await deps.jobs.enqueue(externalIntentJob(intent.id, error.delayMs));
          else if (error instanceof JsonColumnMismatchError)
            reportJsonColumnOnce("External execution needs stored-data repair", error.row);
          else
            getLogger().error("external execution reconciliation failed", error, {
              "execution.id": intent.executionId,
            });
        } finally {
          // Advance failed rows too, so an unavailable owner cannot starve the next batch.
          await runAsSystem("advance external reconciliation cursor", () =>
            deps.prisma.externalExecutionIntent.updateMany({
              where: { id: intent.id },
              data: { updatedAt: new Date() },
            }),
          );
        }
      }),
    );
  }
  async function configure(scope: { spaceId: string; userId: string }, input: unknown) {
    const parsed = ExternalExecutionConfiguration.safeParse(input);
    if (!parsed.success)
      throw new ExternalExecutionError("BAD_REQUEST", "Invalid external execution policy.");
    return deps.prisma.$transaction(async (tx) => {
      await assertMember(tx, scope, true);
      if (
        parsed.data.supervisorBotId &&
        !(await eligibleOwner(tx, scope.spaceId, parsed.data.supervisorBotId))
      )
        throw new ExternalExecutionError("BAD_REQUEST", "Supervisor unavailable.");
      return tx.externalExecutionPolicy.upsert({
        where: { spaceId: scope.spaceId },
        create: { spaceId: scope.spaceId, ...parsed.data },
        update: parsed.data,
      });
    });
  }
  async function grant(
    scope: { spaceId: string; userId: string },
    botId: string,
    enabled: boolean,
    maxDurationMs = 60_000,
  ) {
    if (!Number.isInteger(maxDurationMs) || maxDurationMs < 1000 || maxDurationMs > 60_000)
      throw new ExternalExecutionError("BAD_REQUEST", "Invalid execution duration.");
    return deps.prisma.$transaction(async (tx) => {
      await assertMember(tx, scope, true);
      if (!(await eligibleOwner(tx, scope.spaceId, botId)))
        throw new ExternalExecutionError("BAD_REQUEST", "Bot unavailable.");
      return tx.externalExecutionGrant.upsert({
        where: { spaceId_botId: { spaceId: scope.spaceId, botId } },
        create: { spaceId: scope.spaceId, botId, enabled, maxDurationMs },
        update: { enabled, maxDurationMs, generation: { increment: 1 } },
      });
    });
  }
  async function stop(actor: ExternalActor, executionId: string) {
    const intent = await withLockedExecution(
      deps,
      executionId,
      async (tx, { execution, owner }) => {
        await assertActor(tx, actor);
        const policy = await tx.externalExecutionPolicy.findUnique({
          where: { spaceId: actor.spaceId },
        });
        const supervisor = await eligibleOwner(tx, actor.spaceId, policy?.supervisorBotId ?? null);
        if (
          execution.spaceId !== actor.spaceId ||
          (owner?.botId !== actor.botId && supervisor?.botId !== actor.botId)
        )
          throw new ExternalExecutionError(
            "FORBIDDEN",
            "Only an authorized owner or supervisor can stop this execution.",
          );
        return createIntent(deps, tx, {
          spaceId: execution.spaceId,
          executionId,
          kind: "stop",
          correlation: `stop:${executionId}`,
        });
      },
    );
    start(intent.id);
    return { executionId, stopRequested: true };
  }
  async function reassign(
    scope: { spaceId: string; userId: string; botId?: string },
    executionId: string,
    botId: string,
    actor?: ExternalActor,
  ) {
    const intents = await withLockedExecution(
      deps,
      executionId,
      async (tx, { execution }) => {
        if (actor) await assertActor(tx, actor);
        const member = await assertMember(tx, { spaceId: scope.spaceId, userId: scope.userId });
        const policy = await tx.externalExecutionPolicy.findUnique({
          where: { spaceId: scope.spaceId },
        });
        const supervisor = await eligibleOwner(tx, scope.spaceId, policy?.supervisorBotId ?? null);
        if (
          member.role !== "owner" &&
          !(
            supervisor?.userId === scope.userId &&
            (!scope.botId || supervisor.botId === scope.botId)
          )
        )
          throw new ExternalExecutionError(
            "FORBIDDEN",
            "Only an authorized supervisor or Space owner can reassign this execution.",
          );
        if (scope.spaceId !== execution.spaceId || !(await eligibleOwner(tx, scope.spaceId, botId)))
          throw new ExternalExecutionError("FORBIDDEN", "Execution owner unavailable.");
        if (execution.ticketId)
          await tx.ticket.update({
            where: { id: execution.ticketId },
            data: { assigneeBotId: botId },
          });
        else
          await tx.externalExecutionRouting.update({
            where: { executionId },
            data: { accountableBotId: botId, generation: { increment: 1 } },
          });
        const route = await tx.externalExecutionRouting.findUniqueOrThrow({
          where: { executionId },
        });
        const blocked = await tx.externalExecutionAction.findMany({
          where: { executionId, state: "blocked" },
        });
        const created: string[] = [];
        for (const action of blocked) {
          await tx.externalExecutionAction.update({
            where: { id: action.id },
            data: {
              state: "pending",
              kind: "request_review",
              ownerBotId: botId,
              ownerUserId: (await eligibleOwner(tx, scope.spaceId, botId))!.userId,
              routingGeneration: route.generation,
              restricted: false,
            },
          });
          const intent = await createIntent(deps, tx, {
            spaceId: scope.spaceId,
            executionId,
            kind: "action",
            correlation: `action:${action.id}`,
          });
          created.push(intent.id);
        }
        return created;
      },
      [botId],
    );
    for (const id of intents) start(id);
    await signalChange(scope.spaceId);
    return { executionId, reassigned: true };
  }
  async function runSettled(runId: string) {
    const review = await deps.prisma.externalExecutionReviewRun.findUnique({ where: { runId } });
    if (!review) return;
    const intent = await deps.prisma.externalExecutionIntent.findUnique({
      where: {
        correlation:
          review.subjectKey === "primary"
            ? `review:${review.obligationId}`
            : `action:${review.subjectKey}`,
      },
    });
    if (intent && intent.state !== "completed") start(intent.id);
  }
  return {
    admit,
    decide,
    work,
    reconcile,
    configure,
    grant,
    stop,
    reassign,
    runSettled,
    canClaimReview: externalReviewCanClaim,
    status: (scope: { spaceId: string; userId: string; botId?: string }, id: string) =>
      readExternalExecution(deps, scope, id),
    available: (scope: { spaceId: string; userId: string; botId: string }) =>
      externalToolsAvailable(deps.prisma, scope),
  };
}
export type ExternalExecutionService = ReturnType<typeof createExternalExecutionService>;
